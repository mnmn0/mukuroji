import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ResourceAssignment, ResourceRequest, WorkloadCell, WorkloadMemberSummary, WorkloadSnapshot } from '@mukuroji/contracts'
import { createTranslator } from '../src/shared/i18n/i18n'
import { createTeamCapacityOverview, createTeamCapacityRange, isSnapshotOnWeekStart } from '../src/workload/model/teamCapacity'
import { TeamCapacityView } from '../src/workload/ui/TeamCapacityView'

const t = createTranslator('en')
const workday = { enabled: true, minutes: 480 }
const dayOff = { enabled: false, minutes: 0 }
const schedule: WorkloadMemberSummary['schedule'] = {
  monday: workday, tuesday: workday, wednesday: workday, thursday: workday, friday: workday, saturday: dayOff, sunday: dayOff,
}
/** Monday of the first week. */
const firstWeek = '2026-12-07'
const weekStarts = ['2026-12-07', '2026-12-14', '2026-12-21', '2026-12-28', '2027-01-04', '2027-01-11']

/**
 * Creates six weekly cells with 40h capacity, overriding some weeks.
 *
 * @param overrides - Cell fields by week index.
 * @returns Weekly cells.
 */
function weeklyCells(overrides: Record<number, Partial<WorkloadCell>> = {}): WorkloadCell[] {
  return weekStarts.map((fromDate, index) => ({
    fromDate,
    toDate: fromDate,
    label: fromDate,
    capacityMinutes: 2400,
    allocatedMinutes: 0,
    tentativeAllocatedMinutes: 0,
    plannedEffortMinutes: 0,
    actualMinutes: 0,
    remainingEffortMinutes: 0,
    utilizationPercent: 0,
    varianceMinutes: 0,
    status: 'under',
    ...overrides[index],
  }))
}

/**
 * Creates a member summary.
 *
 * @param memberId - Member key.
 * @param fields - Fields to override.
 * @returns Member summary with six weekly cells.
 */
function member(memberId: string, fields: Partial<WorkloadMemberSummary> = {}): WorkloadMemberSummary {
  return {
    memberId,
    displayName: memberId,
    skills: [],
    timeZone: 'Asia/Tokyo',
    schedule,
    holidays: [],
    profileRevision: 1,
    tentativeAssignmentCells: {},
    absences: [],
    timeOff: [],
    cells: weeklyCells(),
    capacityMinutes: 14_400,
    allocatedMinutes: 0,
    plannedEffortMinutes: 0,
    actualMinutes: 0,
    remainingEffortMinutes: 0,
    overloaded: false,
    ...fields,
  }
}

/**
 * Creates an assignment.
 *
 * @param fields - Fields that differ from a confirmed one-week assignment.
 * @returns Assignment.
 */
function assignment(fields: Partial<ResourceAssignment> & Pick<ResourceAssignment, 'id' | 'memberId'>): ResourceAssignment {
  return {
    workspaceId: 'workspace-1',
    teamId: 'team-1',
    skillIds: [],
    fromDate: '2026-12-14',
    toDate: '2026-12-18',
    allocationMinutes: 600,
    plannedEffortMinutes: 600,
    confidential: false,
    status: 'confirmed',
    revision: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...fields,
  }
}

/**
 * Creates a weekly snapshot of the six weeks.
 *
 * @param fields - Fields to override.
 * @returns Snapshot.
 */
function snapshot(fields: Partial<WorkloadSnapshot> = {}): WorkloadSnapshot {
  return {
    schemaVersion: 1,
    workspaceId: 'workspace-1',
    teamId: 'team-1',
    fromDate: firstWeek,
    toDate: '2027-01-17',
    granularity: 'week',
    weekStartDay: 1,
    members: [],
    requests: [],
    assignments: [],
    redactedAssignmentCount: 0,
    redactedRequestCount: 0,
    unassignedRequestCells: {},
    revision: 1,
    generatedAt: '2026-12-07T00:00:00.000Z',
    viewer: { memberId: 'mika', canManage: true },
    ...fields,
  }
}

describe('Team capacity overview', () => {
  test('starts the six weeks on the Workspace week start that contains today', () => {
    expect(createTeamCapacityRange('2026-12-10', 1)).toEqual({ fromDate: '2026-12-07', toDate: '2027-01-17' })
    expect(createTeamCapacityRange('2026-12-10', 0)).toEqual({ fromDate: '2026-12-06', toDate: '2027-01-16' })
  })

  test('counts work in other Teams toward the load and tells tentative overload from confirmed overload', () => {
    const overview = createTeamCapacityOverview(snapshot({
      members: [member('aoi', {
        cells: weeklyCells({
          0: { allocatedMinutes: 1800, workspaceAllocatedMinutes: 2700 },
          1: { allocatedMinutes: 2700, tentativeAllocatedMinutes: 900 },
          2: { allocatedMinutes: 2100 },
          3: { capacityMinutes: 0 },
          4: { allocatedMinutes: 2000, workspaceCapacityMinutes: 960 },
        }),
      })],
    }), [])

    const weeks = overview.rows[0]?.weeks ?? []
    expect(weeks.map((week) => week.state)).toEqual(['over', 'over-if-tentative', 'full', 'unavailable', 'over', 'free'])
    expect(weeks[0]?.otherTeamsMinutes).toBe(900)
    expect([weeks[1]?.confirmedMinutes, weeks[1]?.tentativeMinutes]).toEqual([1800, 900])
    expect(weeks[4]?.capacityMinutes).toBe(960)
  })

  test('keeps tentative work in other Teams tentative', () => {
    // 40h capacity, 30h confirmed here, and 15h tentative in another Team: confirmed work still fits.
    const overview = createTeamCapacityOverview(snapshot({
      members: [member('aoi', {
        cells: weeklyCells({
          0: { allocatedMinutes: 1800, workspaceAllocatedMinutes: 2700, workspaceTentativeAllocatedMinutes: 900 },
        }),
      })],
    }), [])

    const week = overview.rows[0]?.weeks?.[0]
    expect(week?.state).toBe('over-if-tentative')
    expect([week?.otherTeamsMinutes, week?.otherTeamsTentativeMinutes]).toEqual([900, 900])
  })

  test('lists members without a schedule after the others', () => {
    const overview = createTeamCapacityOverview(
      snapshot({ members: [member('ren')] }),
      [{ id: 'aoi', name: 'Aoi' }, { id: 'ren', name: 'Ren' }],
    )

    expect(overview.rows.map((row) => [row.name, row.weeks !== undefined])).toEqual([['ren', true], ['Aoi', false]])
  })

  test('shows the absences the server joined and offers the overlapping assignments', () => {
    const overview = createTeamCapacityOverview(snapshot({
      members: [member('aoi', {
        absences: [{
          fromDate: '2026-12-18',
          toDate: '2026-12-21',
          minutes: 720,
          days: [{ date: '2026-12-18', minutes: 480 }, { date: '2026-12-21', minutes: 240 }],
        }],
        cells: weeklyCells({ 1: { capacityMinutes: 1920, allocatedMinutes: 2000 } }),
      })],
      assignments: [assignment({ id: 'a-1', memberId: 'aoi' })],
    }), [])

    const absence = overview.impacts.find((impact) => impact.kind === 'time-off')
    expect(absence).toMatchObject({
      fromDate: '2026-12-18', toDate: '2026-12-21', minutes: 720, overWeekIndexes: [1], overIfTentativeWeekIndexes: [],
    })
    expect(absence?.kind === 'time-off' ? absence.assignments.map((item) => item.id) : []).toEqual(['a-1'])
    expect(overview.rows[0]?.weeks?.map((week) => week.timeOffMinutes)).toEqual([0, 480, 240, 0, 0, 0])
  })

  test('ties an absence only to the weeks and assignments of the days it removes time from', () => {
    // The server joins 12/11 and 12/21 across a week of holidays, so the week between loses no time to the absence.
    const overview = createTeamCapacityOverview(snapshot({
      members: [member('aoi', {
        absences: [{
          fromDate: '2026-12-11',
          toDate: '2026-12-21',
          minutes: 960,
          days: [{ date: '2026-12-11', minutes: 480 }, { date: '2026-12-21', minutes: 480 }],
        }],
        cells: weeklyCells({ 1: { allocatedMinutes: 2500 } }),
      })],
      assignments: [assignment({ id: 'a-1', memberId: 'aoi' })],
    }), [])

    const absence = overview.impacts.find((impact) => impact.kind === 'time-off')
    expect(absence).toMatchObject({ overWeekIndexes: [], overIfTentativeWeekIndexes: [] })
    expect(absence?.kind === 'time-off' ? absence.assignments : undefined).toEqual([])
    expect(overview.rows[0]?.weeks?.[1]?.state).toBe('over')
  })

  test('tells an absence week that is over only with tentative work', () => {
    const overview = createTeamCapacityOverview(snapshot({
      members: [member('aoi', {
        absences: [{ fromDate: '2026-12-18', toDate: '2026-12-18', minutes: 480, days: [{ date: '2026-12-18', minutes: 480 }] }],
        cells: weeklyCells({ 1: { capacityMinutes: 1920, allocatedMinutes: 2100, tentativeAllocatedMinutes: 300 } }),
      })],
    }), [])

    expect(overview.impacts[0]).toMatchObject({ overWeekIndexes: [1], overIfTentativeWeekIndexes: [1] })
  })

  test('leaves out weeks a tentative assignment does not change', () => {
    // The assignment starts on Saturday, so the server put none of it in the first week, which is already over.
    const overview = createTeamCapacityOverview(snapshot({
      members: [member('aoi', {
        cells: weeklyCells({
          1: { allocatedMinutes: 2500 },
          2: { allocatedMinutes: 2500, tentativeAllocatedMinutes: 600 },
        }),
        tentativeAssignmentCells: { 't-1': [0, 0, 600, 0, 0, 0] },
      })],
      assignments: [assignment({
        id: 't-1', memberId: 'aoi', status: 'tentative', fromDate: '2026-12-19', toDate: '2026-12-22', allocationMinutes: 600,
      })],
    }), [])

    expect(overview.rows[0]?.weeks?.[1]?.state).toBe('over')
    expect(overview.impacts[0]).toMatchObject({ overWeekIndexes: [2], alreadyOverWeekIndexes: [] })
  })

  test('tells a tentative assignment that adds to a week already over apart from one that fits', () => {
    // 45h confirmed against 40h, and an 8h tentative assignment in the same week.
    const overview = createTeamCapacityOverview(snapshot({
      members: [member('aoi', {
        cells: weeklyCells({ 1: { allocatedMinutes: 3180, tentativeAllocatedMinutes: 480 } }),
        tentativeAssignmentCells: { 't-1': [0, 480, 0, 0, 0, 0] },
      })],
      assignments: [assignment({ id: 't-1', memberId: 'aoi', status: 'tentative', allocationMinutes: 480 })],
    }), [])

    expect(overview.impacts[0]).toMatchObject({ overWeekIndexes: [], alreadyOverWeekIndexes: [1] })
    const html = renderToStaticMarkup(
      <TeamCapacityView
        canManage
        isLoading={false}
        isMutationPending={false}
        locale="en"
        overview={overview}
        redactedAssignmentCount={0}
        t={t}
        onChangeAssignmentStatus={() => undefined}
        onMoveAssignment={() => undefined}
        onRetry={() => undefined}
      />,
    )
    expect(html).toContain('is already over capacity; confirming adds more')
    expect(html).not.toContain('Fits when confirmed')
  })

  test('judges each tentative assignment by itself when several share a week', () => {
    // 40h capacity, 30h confirmed, and two 8h tentative assignments: confirming either one alone still fits.
    const overview = createTeamCapacityOverview(snapshot({
      members: [member('aoi', {
        cells: weeklyCells({ 1: { allocatedMinutes: 2760, tentativeAllocatedMinutes: 960 } }),
        tentativeAssignmentCells: { 't-1': [0, 480, 0, 0, 0, 0], 't-2': [0, 480, 0, 0, 0, 0] },
      })],
      assignments: [
        assignment({ id: 't-1', memberId: 'aoi', status: 'tentative', allocationMinutes: 480 }),
        assignment({ id: 't-2', memberId: 'aoi', status: 'tentative', allocationMinutes: 480 }),
      ],
    }), [])

    expect(overview.rows[0]?.weeks?.[1]?.state).toBe('over-if-tentative')
    expect(overview.impacts.map((impact) => impact.overWeekIndexes)).toEqual([[], []])
  })

  test('flags a tentative assignment that goes over by itself only in its own week', () => {
    const overview = createTeamCapacityOverview(snapshot({
      members: [member('aoi', {
        cells: weeklyCells({
          1: { allocatedMinutes: 2400, tentativeAllocatedMinutes: 600 },
          2: { allocatedMinutes: 2500, tentativeAllocatedMinutes: 600 },
        }),
        tentativeAssignmentCells: { 't-1': [0, 600, 600, 0, 0, 0] },
      })],
      assignments: [assignment({
        id: 't-1', memberId: 'aoi', status: 'tentative', fromDate: '2026-12-14', toDate: '2026-12-25', allocationMinutes: 1200,
      })],
    }), [])

    expect(overview.impacts[0]?.overWeekIndexes).toEqual([2])
  })

  test('uses the server split of a tentative assignment across weeks', () => {
    // The server put all 8h in the second week (the first is calendar leave), where 36h are confirmed.
    const overview = createTeamCapacityOverview(snapshot({
      members: [member('aoi', {
        timeOff: ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'].map((date) => ({ date, minutes: 480 })),
        cells: weeklyCells({
          1: { capacityMinutes: 0 },
          2: { allocatedMinutes: 2640, tentativeAllocatedMinutes: 480 },
        }),
        tentativeAssignmentCells: { 't-1': [0, 0, 480, 0, 0, 0] },
      })],
      assignments: [assignment({
        id: 't-1', memberId: 'aoi', status: 'tentative', fromDate: '2026-12-14', toDate: '2026-12-25', allocationMinutes: 480,
      })],
    }), [])

    expect(overview.impacts.find((impact) => impact.kind === 'tentative')?.overWeekIndexes).toEqual([2])
  })

  test('puts a tentative assignment that would go over before one that fits', () => {
    const overview = createTeamCapacityOverview(snapshot({
      members: [
        member('aoi', {
          cells: weeklyCells({ 1: { allocatedMinutes: 2600, tentativeAllocatedMinutes: 600 } }),
          tentativeAssignmentCells: { over: [0, 600, 0, 0, 0, 0] },
        }),
        member('ren', {
          cells: weeklyCells({ 0: { allocatedMinutes: 600, tentativeAllocatedMinutes: 600 } }),
          tentativeAssignmentCells: { fits: [600, 0, 0, 0, 0, 0] },
        }),
      ],
      assignments: [
        assignment({ id: 'fits', memberId: 'ren', status: 'tentative', fromDate: '2026-12-07', toDate: '2026-12-11' }),
        assignment({ id: 'over', memberId: 'aoi', status: 'tentative' }),
        assignment({ id: 'gone', memberId: 'aoi', status: 'canceled' }),
      ],
    }), [])

    expect(overview.impacts.map((impact) => impact.id)).toEqual(['tentative:over', 'tentative:fits'])
  })

  test('finds the weeks in which a role has less free time than the unassigned requests need', () => {
    const overview = createTeamCapacityOverview(snapshot({
      members: [
        member('qa-1', { role: 'QA', cells: weeklyCells({ 0: { allocatedMinutes: 2100 } }) }),
        member('dev-1', { role: 'Dev' }),
      ],
      requests: [{
        id: 'r-1',
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        title: 'Regression test',
        role: 'qa',
        skillIds: [],
        fromDate: '2026-12-07',
        toDate: '2026-12-13',
        requestedMinutes: 1200,
        confidential: false,
        status: 'partially-filled',
        revision: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      }],
      assignments: [assignment({ id: 'filled', memberId: 'qa-1', requestId: 'r-1', allocationMinutes: 600 })],
      unassignedRequestCells: { 'r-1': [{ fromDate: '2026-12-07', toDate: '2026-12-13', minutes: 600 }] },
    }), [])

    expect(overview.roles.map((role) => [role.role, role.shortMinutes])).toEqual([['QA', 300], ['Dev', 0]])
    expect(overview.roles[0]?.weeks[0]).toEqual({ demandMinutes: 600, freeMinutes: 300, shortMinutes: 300 })
  })

  test('takes the unassigned minutes from the server so hidden assignments are not counted as demand', () => {
    const overview = createTeamCapacityOverview(snapshot({
      members: [member('qa-1', { role: 'QA', cells: weeklyCells({ 0: { allocatedMinutes: 2100 } }) })],
      requests: [{
        id: 'r-1', workspaceId: 'workspace-1', teamId: 'team-1', title: 'Regression test', role: 'QA', skillIds: [],
        fromDate: '2026-12-07', toDate: '2026-12-13', requestedMinutes: 1200, confidential: false, status: 'partially-filled',
        revision: 1, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
      }],
      unassignedRequestCells: { 'r-1': [] },
    }), [])

    expect(overview.roles[0]?.shortMinutes).toBe(0)
  })

  test('puts the uncovered minutes of a request in the weeks the server returns them for', () => {
    const overview = createTeamCapacityOverview(snapshot({
      members: [member('qa-1', { role: 'QA' })],
      requests: [{
        id: 'r-1', workspaceId: 'workspace-1', teamId: 'team-1', title: 'Regression test', role: 'QA', skillIds: [],
        fromDate: '2026-12-07', toDate: '2026-12-20', requestedMinutes: 4800, confidential: false, status: 'partially-filled',
        revision: 1, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
      }],
      // The first week is already assigned, so only the second week still needs time.
      unassignedRequestCells: { 'r-1': [{ fromDate: '2026-12-14', toDate: '2026-12-20', minutes: 2400 }] },
    }), [])

    expect(overview.roles[0]?.weeks.slice(0, 2).map((week) => week.demandMinutes)).toEqual([0, 2400])
  })

  test('keeps the uncovered week of a filled request whose assignments sit in another week, and leaves out canceled requests', () => {
    const request: ResourceRequest = {
      id: 'r-1', workspaceId: 'workspace-1', teamId: 'team-1', title: 'Regression test', role: 'QA', skillIds: [],
      fromDate: '2026-12-07', toDate: '2026-12-20', requestedMinutes: 4800, confidential: false, status: 'filled',
      revision: 1, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    }
    const cells = [{ fromDate: '2026-12-14', toDate: '2026-12-20', minutes: 2400 }]
    const overview = createTeamCapacityOverview(snapshot({
      members: [member('qa-1', { role: 'QA' })],
      requests: [request, { ...request, id: 'r-2', status: 'canceled' }],
      unassignedRequestCells: { 'r-1': cells, 'r-2': cells },
    }), [])

    expect(overview.roles[0]?.weeks[1]?.demandMinutes).toBe(2400)
  })

  test('tells a snapshot bucketed on another week start apart', () => {
    expect(isSnapshotOnWeekStart(snapshot(), 1)).toBe(true)
    expect(isSnapshotOnWeekStart(snapshot({ weekStartDay: 1 }), 0)).toBe(false)
  })

  test('says when work in other Teams is unknown', () => {
    expect(createTeamCapacityOverview(snapshot({ workspaceTotalsUnavailable: true }), []).workspaceTotalsUnavailable).toBe(true)
    expect(createTeamCapacityOverview(snapshot(), []).workspaceTotalsUnavailable).toBe(false)
  })
})

describe('Team capacity view', () => {
  const overview = createTeamCapacityOverview(snapshot({
    members: [member('aoi', {
      role: 'QA',
      cells: weeklyCells({ 1: { allocatedMinutes: 2600, tentativeAllocatedMinutes: 600 } }),
      tentativeAssignmentCells: { over: [0, 600, 0, 0, 0, 0] },
    })],
    assignments: [
      assignment({ id: 'over', memberId: 'aoi', workItemId: 'MUK-12', status: 'tentative' }),
      assignment({ id: 'done', memberId: 'aoi', workItemId: 'MUK-34', status: 'confirmed' }),
    ],
  }), [])

  /**
   * Renders the view.
   *
   * @param canManage - Whether the viewer may change assignments.
   * @returns Static markup.
   */
  const render = (canManage: boolean) => renderToStaticMarkup(
    <TeamCapacityView
      canManage={canManage}
      isLoading={false}
      isMutationPending={false}
      locale="en"
      overview={overview}
      redactedAssignmentCount={0}
      t={t}
      onChangeAssignmentStatus={() => undefined}
      onMoveAssignment={() => undefined}
      onRetry={() => undefined}
    />,
  )

  test('shows the impact first with its overloaded week and offers confirm and cancel to a manager', () => {
    const html = render(true)

    expect(html.indexOf('Load changes')).toBeLessThan(html.indexOf('Six-week load'))
    expect(html).toContain('Confirming goes over capacity in the week of 12/14')
    expect(html).toContain('MUK-12')
    expect(html).toContain('>Confirm<')
    expect(html).toContain('>Cancel assignment<')
    expect(render(false)).not.toContain('>Confirm<')
    expect(render(false)).not.toContain('>Cancel assignment<')
    expect(render(false)).toContain('MUK-12')
  })

  test('lets a manager return a confirmed assignment to tentative or cancel it', () => {
    const html = render(true)

    expect(overview.confirmedAssignments.map((item) => item.id)).toEqual(['done'])
    expect(html).toContain('Confirmed assignments')
    expect(html).toContain('MUK-34')
    expect(html).toContain('>Return to tentative<')
    // One cancel button on the tentative impact row and one on the confirmed assignment.
    expect(html.split('>Cancel assignment<').length - 1).toBe(2)
    expect(render(false)).not.toContain('Confirmed assignments')
  })

  test('warns that members may be missing when Project member lists fail', () => {
    const html = renderToStaticMarkup(
      <TeamCapacityView
        canManage
        directoryFailedCount={2}
        isLoading={false}
        isMutationPending={false}
        locale="en"
        overview={overview}
        redactedAssignmentCount={0}
        t={t}
        onChangeAssignmentStatus={() => undefined}
        onMoveAssignment={() => undefined}
        onRetry={() => undefined}
        onRetryDirectory={() => undefined}
      />,
    )

    expect(html).toContain('Could not load the members of 2 Projects')
  })

  test('renders the weeks as a table and as a phone list', () => {
    const html = render(true)

    expect(html).toContain('data-testid="team-capacity-table"')
    expect(html).toContain('data-testid="team-capacity-list"')
    expect(html).toContain('43.3 / 40h')
  })
})
