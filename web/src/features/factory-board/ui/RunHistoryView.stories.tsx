import { classifyAgentRunStopReason, type AgentRunHistoryEntry, type AgentRunOutcome, type AgentRunReportKind } from '@mukuroji/contracts'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import { expect, fn, userEvent, within } from 'storybook/test'
import { mergeRunHistories, runHistoryProjectKey } from '../model/runHistory'
import { RunHistoryView, type RunHistoryFilterState, type RunHistoryViewProps } from './RunHistoryView'
import { createRunHistoryLabels } from './runHistoryLabels'

/** Labels of the stories. */
const labels = createRunHistoryLabels('ja')

/** Date format of the stories. */
const dateTimeFormat = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })

/**
 * Creates one finished run of the story history.
 *
 * @param teamId - Team of the run.
 * @param sequence - Distinguishes runs; a higher number finished later.
 * @param patch - Fields to override.
 * @returns The run.
 */
function entry(teamId: string, sequence: number, patch: Partial<AgentRunHistoryEntry> = {}): AgentRunHistoryEntry {
  const finishedAt = new Date(Date.UTC(2026, 10, 20, sequence)).toISOString()
  return {
    schemaVersion: 1, runId: `run_00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`, teamId,
    workItemId: `task-${sequence}`, assigneeUserId: 'member-1', runtime: 'claude-code', agentName: 'Claude Code', state: 'finished',
    outcome: 'completed', startRevision: 2, leaseMinutes: 30,
    startedAt: new Date(Date.UTC(2026, 10, 20, sequence) - 75 * 60_000).toISOString(),
    lastHeartbeatAt: finishedAt, leaseExpiresAt: finishedAt, stalled: false, finishedAt, finishedBy: 'agent', reportCount: 2,
    workItemTitle: `ログイン画面の不具合を直す ${sequence}`, ...patch,
  }
}

/**
 * Creates a run that did not finish as completed, with its last report and the stop reason the
 * shared rule gives.
 *
 * @param teamId - Team of the run.
 * @param sequence - Distinguishes runs; a higher number finished later.
 * @param outcome - How the run ended.
 * @param lastReport - Kind, excerpt, and failed command count of the run's last report; absent when it sent none.
 * @param patch - Other fields to override.
 * @returns The run.
 */
function stopped(
  teamId: string,
  sequence: number,
  outcome: Exclude<AgentRunOutcome, 'completed'>,
  lastReport: { /** Kind of report. */ kind: AgentRunReportKind; /** Start of its comment. */ excerpt: string; /** Failed commands. */ failed?: number } | undefined,
  patch: Partial<AgentRunHistoryEntry> = {},
): AgentRunHistoryEntry {
  const run = entry(teamId, sequence, { outcome, reportCount: lastReport === undefined ? 0 : 2, ...patch })
  const latestReport = lastReport === undefined ? undefined : {
    runId: run.runId, sequence: 2, kind: lastReport.kind, createdAt: run.lastHeartbeatAt, excerpt: lastReport.excerpt,
    verificationCounts: { passed: 3, failed: lastReport.failed ?? 0, skipped: 0 }, artifactCount: 0,
  }
  const stopReason = classifyAgentRunStopReason(outcome, latestReport)
  return { ...run, ...(latestReport === undefined ? {} : { latestReport }), ...(stopReason === undefined ? {} : { stopReason }) }
}

/** History of two Teams with every outcome and every reason a run did not succeed. */
const history = mergeRunHistories([
  {
    teamId: 'team-core', from: '2026-11-13T00:00:00.000Z', to: '2026-11-20T23:59:59.000Z', hasMore: false,
    runs: [
      entry('team-core', 9, { projectId: 'refero' }),
      stopped('team-core', 7, 'failed', { kind: 'verification', excerpt: 'bun test で 2 件失敗: ログイン後の移動先が古い URL のままです。', failed: 2 }, { projectId: 'refero', runtime: 'codex', agentName: 'Codex' }),
      stopped('team-core', 6, 'failed', undefined),
      stopped('team-core', 3, 'paused', { kind: 'handoff', excerpt: '本番の環境変数を変えてよいか確認させてください。' }),
    ],
  },
  {
    teamId: 'team-mobile', from: '2026-11-13T00:00:00.000Z', to: '2026-11-20T23:59:59.000Z', hasMore: false,
    runs: [
      stopped('team-mobile', 8, 'released', { kind: 'progress', excerpt: '設定画面の項目を並べ替えたところで止めました。' }, { projectId: 'refero', workItemTitle: 'Push 通知の設定画面' }),
      stopped('team-mobile', 5, 'superseded', { kind: 'progress', excerpt: 'API の型を更新しています。' }),
    ],
  },
], { 'team-core': 'Core', 'team-mobile': 'Mobile' })

/** Filters the history opens with. */
const initialFilters: RunHistoryFilterState = { days: 7, teamId: '', outcome: '', runtime: '', projectId: '', mineOnly: false }

/**
 * Keeps the filters in story state, as the page does.
 *
 * @param props - View props; `filters` is the initial value.
 * @returns View with local filters.
 */
function StatefulRunHistoryView(props: RunHistoryViewProps) {
  const [filters, setFilters] = useState(props.filters)
  return (
    <RunHistoryView
      {...props}
      filters={filters}
      onFiltersChange={(next) => {
        setFilters(next)
        props.onFiltersChange(next)
      }}
    />
  )
}

/** Metadata of the Run history stories. */
const meta = {
  title: 'Application/Factory Board/Run History',
  component: RunHistoryView,
  decorators: [(Story) => <div className="min-h-svh bg-[var(--workbench-canvas)] p-4"><Story /></div>],
  args: {
    labels,
    filters: initialFilters,
    teams: [{ id: 'team-core', name: 'Core' }, { id: 'team-mobile', name: 'Mobile' }],
    projects: [
      { id: runHistoryProjectKey('team-core', 'refero'), name: 'Refero (Core)' },
      { id: runHistoryProjectKey('team-mobile', 'refero'), name: 'Refero アプリ (Mobile)' },
    ],
    history,
    isLoading: false,
    projectNames: {
      [runHistoryProjectKey('team-core', 'refero')]: 'Refero',
      [runHistoryProjectKey('team-mobile', 'refero')]: 'Refero アプリ',
    },
    formatDateTime: (value) => dateTimeFormat.format(new Date(value)),
    getWorkItemHref: (row) => `/teams/${row.teamId}/issues?issueId=${row.workItemId}`,
    onNavigate: fn(),
    onFiltersChange: fn(),
    onRetry: fn(),
    onDownload: fn(),
  },
  render: (args) => <StatefulRunHistoryView {...args} />,
} satisfies Meta<typeof RunHistoryView>

export default meta

/** Story type of the Run history. */
type Story = StoryObj<typeof meta>

/**
 * Runs of two Teams. The reasons runs did not succeed come before the table, and one reason filters
 * it; the same Project ID keeps each Team's name, and filters and CSV respond.
 */
export const Default: Story = {
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getAllByTestId('run-history-row')).toHaveLength(6)
    await expect(canvas.getByRole('cell', { name: 'Refero アプリ' })).toBeVisible()
    const reasons = within(canvas.getByRole('region', { name: labels.stopReasonsTitle }))
    const failedChecks = reasons.getByRole('button', { name: new RegExp(labels.stopReasons['verification-failed'], 'u') })
    await expect(failedChecks).toHaveAttribute('aria-pressed', 'false')
    await userEvent.click(failedChecks)
    await expect(failedChecks).toHaveAttribute('aria-pressed', 'true')
    await expect(canvas.getAllByTestId('run-history-row')).toHaveLength(1)
    await userEvent.click(canvas.getByRole('button', { name: labels.download }))
    await expect(args.onDownload).toHaveBeenCalledWith([expect.objectContaining({ stopReason: 'verification-failed' })])
    await userEvent.click(reasons.getByRole('button', { name: labels.clearStopReason }))
    await expect(failedChecks).toHaveAttribute('aria-pressed', 'false')
    await expect(canvas.getAllByTestId('run-history-row')).toHaveLength(6)
    await userEvent.selectOptions(canvas.getByLabelText(labels.outcome), 'failed')
    await expect(args.onFiltersChange).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }))
    await userEvent.click(canvas.getByRole('link', { name: 'Push 通知の設定画面' }))
    await expect(args.onNavigate).toHaveBeenCalledWith('/teams/team-mobile/issues?issueId=task-8')
  },
}

/** Phone width lists one run per row, each led by why it did not succeed and its last report. */
export const Phone: Story = {
  globals: { viewport: { value: 'mobile1', isRotated: false } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const items = canvas.getAllByTestId('run-history-item')
    await expect(items).toHaveLength(6)
    await expect(items[0]).toBeVisible()
    await expect(canvas.queryAllByTestId('run-history-row')[0]).not.toBeVisible()
    await expect(within(items[2]).getByText(labels.stopReasons['verification-failed'])).toBeVisible()
    await expect(canvasElement.ownerDocument.documentElement.scrollWidth).toBeLessThanOrEqual(canvasElement.ownerDocument.documentElement.clientWidth)
  },
}

/** Every run completed, so no reasons are counted. */
export const AllCompleted: Story = {
  args: { history: mergeRunHistories([{ teamId: 'team-core', from: '2026-11-13T00:00:00.000Z', to: '2026-11-20T23:59:59.000Z', hasMore: false, runs: [entry('team-core', 9), entry('team-core', 4)] }], { 'team-core': 'Core' }) },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByTestId('run-history-stop-reasons')).toBeNull()
  },
}

/** First read of the current filters. */
export const Loading: Story = {
  args: { history: undefined, isLoading: true },
}

/** No run matches the filters; the CSV download is unavailable. */
export const Empty: Story = {
  args: { history: { rows: [], hasMore: false } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText(labels.empty)).toBeVisible()
    await expect(canvas.getByRole('button', { name: labels.download })).toBeDisabled()
  },
}

/** The read failed; the alert offers a retry. */
export const LoadError: Story = {
  args: { history: undefined, errorMessage: labels.loadError },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('alert')).toBeVisible()
    await userEvent.click(canvas.getByRole('button', { name: labels.retry }))
    await expect(args.onRetry).toHaveBeenCalled()
  },
}

/** A Team had more runs in the period than one read returns, so the note says runs were left out. */
export const Truncated: Story = {
  args: { history: { ...history, hasMore: true } },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('note')).toHaveTextContent(labels.incomplete)
  },
}

/** One Team's history may not be read by the viewer; the rest is shown and that Team is named. */
export const DeniedTeam: Story = {
  args: { history: { ...history, deniedTeamNames: ['Mobile'] } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('run-history-denied-teams')).toHaveTextContent(labels.deniedTeams.replace('{teams}', 'Mobile'))
    await expect(canvas.getAllByTestId('run-history-row')).toHaveLength(6)
  },
}
