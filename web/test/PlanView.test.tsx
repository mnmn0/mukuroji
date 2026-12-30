import { describe, expect, test } from 'bun:test'
import type { CanonicalWorkItem, ProjectRaidEntry, TeamWorkItemHierarchyNode } from '@mukuroji/contracts'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  createPlanProjectKey,
  createPlanRows,
  placePlanBar,
  readPlanScope,
  resolvePlanWindow,
  type PlanRowsState,
  writePlanScope,
} from '../src/features/plan/model/planRows'
import { PlanView } from '../src/features/plan/ui/PlanView'
import { teamIssueFixtures } from '../src/issues/fixtures'
import { createTranslator } from '../src/shared/i18n/i18n'
import { createDefaultDateRangeTaskSchedule, createDefaultDueDateTaskSchedule } from '../src/tasks/model/taskSchedule'

const [baseWorkItem] = teamIssueFixtures
if (!baseWorkItem) throw new Error('Team Work Item fixtures must not be empty.')

/**
 * Creates a Work Item of Team `core` in Project `alpha`.
 *
 * @param id - Work Item ID.
 * @param title - Title.
 * @param schedule - Schedule.
 * @returns The Work Item.
 */
function workItem(id: string, title: string, schedule: CanonicalWorkItem['schedule']): CanonicalWorkItem {
  return { ...baseWorkItem!, id, key: undefined, title, teamId: 'core', assignedProjectId: 'alpha', schedule }
}

/**
 * Creates a hierarchy node.
 *
 * @param workItemId - Work Item ID.
 * @param wbsNumber - WBS number.
 * @param parentWorkItemId - Parent, or null at the top.
 * @returns The node.
 */
function node(workItemId: string, wbsNumber: string, parentWorkItemId: string | null): TeamWorkItemHierarchyNode {
  return {
    workItemId,
    parentWorkItemId,
    depth: wbsNumber.split('.').length - 1,
    wbsNumber,
    hierarchyRank: 'a',
    childWorkItemIds: [],
  }
}

const design = workItem('design', 'Design', createDefaultDateRangeTaskSchedule('2026-12-01', '2026-12-05'))
const build = workItem('build', 'Build', createDefaultDateRangeTaskSchedule('2026-12-07', '2026-12-18'))
const review = workItem('review', 'Review', createDefaultDueDateTaskSchedule('2026-12-21'))
const loose = workItem('loose', 'Loose', createDefaultDueDateTaskSchedule('2026-12-02'))

const changeRequest: ProjectRaidEntry = {
  id: 'cr-1',
  kind: 'change-request',
  title: 'Push the build back',
  impact: 3,
  status: 'open',
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  relatedWorkItemIds: ['build'],
  scheduleChanges: [{ workItemId: 'build', operation: { type: 'move', targetDate: '2026-12-10' } }],
}

const hierarchyByTeam = new Map([['core', [
  node('design', '1', null),
  node('build', '1.10', 'design'),
  node('review', '1.2', 'design'),
]]])

describe('plan rows', () => {
  test('orders by WBS, indents children, and puts the baseline and pending changes on the line', () => {
    const rows = createPlanRows({
      workItems: [loose, review, build, design],
      hierarchyByTeam,
      keepsHierarchy: true,
      baselineFor: (item) => item.id === 'build'
        ? { workItemId: 'build', startDate: '2026-12-07', endDate: '2026-12-15' }
        : undefined,
      raidEntriesByProject: new Map([[createPlanProjectKey('core', 'alpha'), [
        changeRequest,
        { ...changeRequest, id: 'cr-decided', decision: { outcome: 'approved', decidedAt: '2026-12-02T00:00:00.000Z', decidedByMemberId: 'm' } },
        { ...changeRequest, id: 'cr-closed', status: 'closed' },
      ]]]),
    })

    // 1.2 comes before 1.10, and a Work Item outside the hierarchy comes last.
    expect(rows.map((row) => row.workItem.id)).toEqual(['design', 'review', 'build', 'loose'])
    expect(rows.map((row) => row.depth)).toEqual([0, 1, 1, 0])
    const buildRow = rows.find((row) => row.workItem.id === 'build')
    expect(buildRow?.baseline).toEqual({ startDate: '2026-12-07', endDate: '2026-12-15' })
    expect(buildRow?.baselineEndDelayDays).toBe(3)
    // Only the open change request without a decision is pending; a move keeps the planned length.
    expect(buildRow?.pendingChanges).toEqual([{
      changeRequestId: 'cr-1',
      title: 'Push the build back',
      projectId: 'alpha',
      type: 'move',
      date: '2026-12-10',
      proposed: { startDate: '2026-12-10', endDate: '2026-12-21' },
    }])
    expect(resolvePlanWindow(rows)).toEqual({ startDate: '2026-12-01', endDate: '2026-12-21' })
  })

  test('lists the viewer’s own work flat by end date, keeping the WBS number', () => {
    const rows = createPlanRows({ workItems: [review, build, loose], hierarchyByTeam, keepsHierarchy: false })
    expect(rows.map((row) => [row.workItem.id, row.depth, row.wbsNumber])).toEqual([
      ['loose', 0, undefined],
      ['build', 0, '1.10'],
      ['review', 0, '1.2'],
    ])
  })

  test('keeps a change request on its own Project after the Work Item moved to another one', () => {
    const rows = createPlanRows({
      workItems: [{ ...build, assignedProjectId: 'beta' }],
      keepsHierarchy: true,
      raidEntriesByProject: new Map([[createPlanProjectKey('core', 'alpha'), [changeRequest]]]),
    })
    expect(rows[0]?.pendingChanges).toEqual([])
  })

  test('does not indent a child whose parent is not in the plan', () => {
    const rows = createPlanRows({ workItems: [build], hierarchyByTeam, keepsHierarchy: true })
    expect(rows[0]?.depth).toBe(0)
  })

  test('puts the actual dates and the completion delay on the line and widens the timeline to them', () => {
    const done = { ...design, actualStartDate: '2026-11-28', actualEndDate: '2026-12-08' }
    const started = { ...build, actualStartDate: '2026-12-09' }
    const stopped: CanonicalWorkItem = { ...review, actualStartDate: '2026-12-15', statusCategory: 'canceled' }
    const rows = createPlanRows({ workItems: [done, started, loose, stopped], hierarchyByTeam, keepsHierarchy: false })
    const byId = new Map(rows.map((row) => [row.workItem.id, row]))
    expect(byId.get('design')?.actual).toEqual({ startDate: '2026-11-28', endDate: '2026-12-08', ongoing: false })
    expect(byId.get('design')?.completionDelayDays).toBe(3)
    expect(byId.get('build')?.actual).toEqual({ startDate: '2026-12-09', ongoing: true })
    // A canceled Work Item keeps its start without an end, but its work is not going on.
    expect(byId.get('review')?.actual).toEqual({ startDate: '2026-12-15', ongoing: false })
    // One moved back before it was finished keeps its start too, without going on to today.
    const reopened: CanonicalWorkItem = { ...build, actualStartDate: '2026-12-09', statusCategory: 'unstarted' }
    expect(createPlanRows({ workItems: [reopened], hierarchyByTeam, keepsHierarchy: false })[0]?.actual)
      .toEqual({ startDate: '2026-12-09', ongoing: false })
    expect(byId.get('build')?.completionDelayDays).toBeUndefined()
    expect(byId.get('loose')?.actual).toBeUndefined()
    expect(resolvePlanWindow(rows)?.startDate).toBe('2026-11-28')
    // Work still going on runs to today, so the timeline reaches it.
    expect(resolvePlanWindow(rows, '2027-01-10')?.endDate).toBe('2027-01-10')
    expect(resolvePlanWindow(rows.filter((row) => row.workItem.id !== 'build'), '2027-01-10')?.endDate).toBe('2026-12-21')
  })

  test('places bars as percentages of the timeline', () => {
    const timeline = { startDate: '2026-12-01', endDate: '2026-12-10' }
    expect(placePlanBar({ startDate: '2026-12-01', endDate: '2026-12-05' }, timeline)).toEqual({ left: 0, width: 50 })
    expect(placePlanBar({ startDate: '2026-12-10', endDate: '2026-12-10' }, timeline)).toEqual({ left: 90, width: 10 })
  })

  test('reads and writes the scope in the URL, falling back to the Team', () => {
    const projectIds = ['alpha']
    expect(readPlanScope(new URLSearchParams('scope=mine'), 'core', projectIds)).toEqual({ kind: 'mine' })
    expect(readPlanScope(new URLSearchParams('scope=project&projectId=alpha'), 'core', projectIds))
      .toEqual({ kind: 'project', teamId: 'core', projectId: 'alpha' })
    expect(readPlanScope(new URLSearchParams('scope=project&projectId=gone'), 'core', projectIds))
      .toEqual({ kind: 'team', teamId: 'core' })
    expect(writePlanScope(new URLSearchParams('scope=project&projectId=alpha&x=1'), { kind: 'team', teamId: 'core' }).toString())
      .toBe('x=1')
    expect(writePlanScope(new URLSearchParams(), { kind: 'project', teamId: 'core', projectId: 'alpha' }).toString())
      .toBe('scope=project&projectId=alpha')
  })
})

describe('PlanView', () => {
  const t = createTranslator('ja')

  /**
   * Creates a loaded plan state.
   *
   * @param overrides - Fields to change.
   * @returns The plan state.
   */
  function planState(overrides: Partial<PlanRowsState> = {}): PlanRowsState {
    return {
      rows: createPlanRows({
        workItems: [design, build],
        hierarchyByTeam,
        keepsHierarchy: true,
        baselineFor: (item) => item.id === 'build' ? { workItemId: 'build', startDate: '2026-12-07', endDate: '2026-12-15' } : undefined,
        raidEntriesByProject: new Map([[createPlanProjectKey('core', 'alpha'), [changeRequest]]]),
      }),
      isLoading: false,
      error: undefined,
      failedProjectCount: 0,
      hierarchyUnavailable: false,
      shownIncomplete: false,
      annotationsLoading: false,
      retry: async () => undefined,
      ...overrides,
    }
  }

  /**
   * Renders the plan to markup.
   *
   * @param plan - Plan state.
   * @param withScopeSwitch - Whether the scope switch is shown.
   * @param editable - Whether the schedule can be changed.
   * @param layout - Layout to draw.
   * @param today - Today as `YYYY-MM-DD`.
   * @returns Static markup.
   */
  function render(plan: PlanRowsState, withScopeSwitch = true, editable = false, layout: 'timeline' | 'calendar' = 'timeline', today = '2026-12-03') {
    return renderToStaticMarkup(
      <PlanView
        layout={layout}
        onLayoutChange={() => undefined}
        {...(editable ? { scheduleChange: { preview: () => new Promise(() => undefined), confirm: async () => undefined } } : {})}
        includeCompleted={false}
        onIncludeCompletedChange={() => undefined}
        onOpenWorkItem={() => undefined}
        plan={plan}
        projects={[{ id: 'alpha', name: 'Alpha' }]}
        scope={{ kind: 'team', teamId: 'core' }}
        t={t}
        teamId="core"
        today={today}
        {...(withScopeSwitch ? { onScopeChange: () => undefined } : {})}
      />,
    )
  }

  test('draws the planned bars as buttons that move the dates only when the schedule can be changed', () => {
    const readOnly = render(planState())
    expect(readOnly).not.toContain('plan-bar-resize')
    expect(readOnly).not.toContain('data-testid="plan-edit-hint"')
    const editable = render(planState(), true, true)
    expect(editable.match(/<button aria-label="[^"]+の日程。[^"]*" [^>]*data-testid="plan-bar-planned"/g)).toHaveLength(2)
    expect(editable.match(/data-testid="plan-bar-resize"/g)).toHaveLength(2)
    expect(editable).toContain('data-testid="plan-edit-hint"')
  })

  test('tells only how to move a deadline, whose end cannot be dragged', () => {
    const html = render(planState({ rows: createPlanRows({ workItems: [review], keepsHierarchy: true }) }), true, true)
    expect(html).toContain('aria-label="Review の日程。左右キーで移動、Enter で確認"')
    expect(html).not.toContain('Shift')
    expect(html).not.toContain('data-testid="plan-bar-resize"')
  })

  test('draws the plan on a month calendar with a list of the Work Items with no dates', () => {
    const readOnly = render(planState(), true, false, 'calendar')
    expect(readOnly).toContain('data-testid="plan-layout-calendar"')
    expect(readOnly).toContain('data-testid="plan-calendar"')
    expect(readOnly).not.toContain('data-testid="plan-rows"')
    expect(readOnly).toContain('2026年12月')
    expect(readOnly).not.toContain('draggable="true"')
    expect(readOnly).not.toContain('data-testid="plan-calendar-hint"')
    expect(readOnly).toContain('data-testid="plan-calendar-unscheduled"')
    const editable = render(planState(), true, true, 'calendar')
    expect(editable).toContain('draggable="true"')
    expect(editable).toContain('data-testid="plan-calendar-hint"')
  })

  test('shows the WBS, the planned and baseline bars, and the change awaiting approval on one line', () => {
    const html = render(planState())
    expect(html).toContain('data-testid="plan-scope-mine"')
    expect(html).toContain('aria-pressed="true" class="min-h-[44px] px-4 text-sm font-semibold transition bg-[var(--workbench-primary-surface)]')
    expect(html.match(/data-testid="plan-row"/g)).toHaveLength(2)
    expect(html).toContain('1.10')
    expect(html.match(/data-testid="plan-bar-planned"/g)).toHaveLength(2)
    expect(html.match(/data-testid="plan-bar-baseline"/g)).toHaveLength(1)
    expect(html.match(/data-testid="plan-bar-pending"/g)).toHaveLength(1)
    expect(html).toContain('承認待ち: 12/10 に移動')
    expect(html).toContain('ベースラインから +3 日')
    // The bars are hidden from screen readers, so the baseline range is read out as text.
    expect(html).toContain('<span class="sr-only">ベースライン: 12/7–12/15</span>')
  })

  test('draws the actual bar and names the actual dates and the delay at completion', () => {
    const done = { ...design, actualStartDate: '2026-12-01', actualEndDate: '2026-12-08' }
    const started = { ...build, actualStartDate: '2026-12-09' }
    const html = render(planState({ rows: createPlanRows({ workItems: [done, started], hierarchyByTeam, keepsHierarchy: true }) }))
    expect(html.match(/data-testid="plan-bar-actual"/g)).toHaveLength(2)
    expect(html).toContain('実績 12/1–12/8')
    expect(html).toContain('完了: 3 日遅れ')
    expect(html).toContain('実績 12/9〜 進行中')
  })

  test('runs the actual bar of work in progress on to today', () => {
    const started = { ...build, actualStartDate: '2026-12-09' }
    const plan = planState({ rows: createPlanRows({ workItems: [design, started], hierarchyByTeam, keepsHierarchy: true }) })
    /**
     * Reads the width of the actual bar drawn for the started line.
     *
     * @param today - Today as `YYYY-MM-DD`.
     * @returns The bar's width in percent of the timeline.
     */
    const actualWidth = (today: string) => {
      const match = /data-testid="plan-bar-actual"[^>]*width:([\d.]+)%|width:([\d.]+)%[^>]*data-testid="plan-bar-actual"/u.exec(render(plan, true, false, 'timeline', today))
      return Number(match?.[1] ?? match?.[2])
    }
    // On its first day the bar covers that day; a week later it reaches today.
    expect(actualWidth('2026-12-15')).toBeGreaterThan(actualWidth('2026-12-09'))
  })

  test('shows the year of a date outside the current year', () => {
    const nextYear = workItem('next', 'Next year', createDefaultDateRangeTaskSchedule('2027-01-04', '2027-01-08'))
    const html = render(planState({ rows: createPlanRows({ workItems: [design, nextYear], keepsHierarchy: true }) }))
    expect(html).toContain('12/1–12/5')
    expect(html).toContain('2027/1/4–2027/1/8')
  })

  test('names the view on the printed plan, with unsaved changes called out', () => {
    expect(render(planState())).toContain('計画（標準の計画・2026-12-03 時点）')
    const named = renderToStaticMarkup(
      <PlanView
        includeCompleted={false}
        onIncludeCompletedChange={() => undefined}
        onOpenWorkItem={() => undefined}
        plan={planState()}
        projects={[]}
        scope={{ kind: 'team', teamId: 'core' }}
        t={t}
        teamId="core"
        today="2026-12-03"
        viewChanged
        viewName="進行中"
      />,
    )
    expect(named).toContain('計画（保存ビュー「進行中」（保存していない変更あり）・2026-12-03 時点）')
  })

  test('tells a saved view from the built-in plan and prints its name as written', () => {
    /**
     * Renders the plan with a saved view open.
     *
     * @param viewName - Name the saved view was given.
     * @returns The rendered markup.
     */
    const renderNamed = (viewName: string) => renderToStaticMarkup(
      <PlanView
        includeCompleted={false}
        onIncludeCompletedChange={() => undefined}
        onOpenWorkItem={() => undefined}
        plan={planState()}
        projects={[]}
        scope={{ kind: 'team', teamId: 'core' }}
        t={t}
        teamId="core"
        today="2026-12-03"
        viewName={viewName}
      />,
    )
    expect(renderNamed('標準の計画')).toContain('計画（保存ビュー「標準の計画」・2026-12-03 時点）')
    expect(renderNamed('R$&D {date}')).toContain('計画（保存ビュー「R$&amp;D {date}」・2026-12-03 時点）')
    // A view standing in for one that could not open gets no title, even in a browser print.
    const unsettled = renderToStaticMarkup(
      <PlanView
        includeCompleted={false}
        onIncludeCompletedChange={() => undefined}
        onOpenWorkItem={() => undefined}
        plan={planState()}
        projects={[]}
        scope={{ kind: 'team', teamId: 'core' }}
        t={t}
        teamId="core"
        today="2026-12-03"
        viewUnsettled="view"
      />,
    )
    expect(unsettled).not.toContain('data-testid="plan-print-title"')
  })

  test('hides the scope switch on a Project plan tab', () => {
    expect(render(planState(), false)).not.toContain('data-testid="plan-scope-mine"')
  })

  test('shows loading, empty, failure, and partial-read notices', () => {
    expect(render(planState({ rows: [], isLoading: true }))).toContain('data-testid="plan-loading"')
    expect(render(planState({ rows: [] }))).toContain('この範囲のタスクはありません。')
    expect(render(planState({ error: new Error('x') }))).toContain('data-testid="plan-error"')
    expect(render(planState({ failedProjectCount: 2 }))).toContain('2 件のプロジェクトはベースラインか承認待ちの変更を読めませんでした。')
    expect(render(planState({ hierarchyUnavailable: true }))).toContain('data-testid="plan-hierarchy-unavailable"')
    // Lines show before their WBS, baseline, and pending changes arrive, and say so.
    expect(render(planState({ annotationsLoading: true }))).toContain('data-testid="plan-annotations-loading"')
    expect(render(planState())).not.toContain('data-testid="plan-annotations-loading"')
    // A partial failure keeps the lines and offers a retry, not only a full failure.
    expect(render(planState({ hierarchyUnavailable: true })).match(/再読み込み/g)).toHaveLength(1)
    expect(render(planState({ failedProjectCount: 1 })).match(/再読み込み/g)).toHaveLength(1)
    // Files would show what could not be read as blank, so they wait for the reload.
    expect(render(planState({ failedProjectCount: 1, shownIncomplete: true }))).toContain('data-testid="plan-export-incomplete"')
    // A failure that only touches lines the view hides keeps the files.
    expect(render(planState({ failedProjectCount: 1 }))).not.toContain('data-testid="plan-export-incomplete"')
    expect(render(planState({ failedProjectCount: 1, shownIncomplete: true }))).not.toContain('data-testid="plan-export-table-csv"')
    expect(render(planState({ failedProjectCount: 1 }))).toContain('data-testid="plan-export-table-csv"')
  })
})
