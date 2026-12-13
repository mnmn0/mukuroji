import { describe, expect, test } from 'bun:test'
import {
  CAPACITY_PLANNING_SCHEMA_VERSION,
  DEFAULT_WORKSPACE_CALENDAR_SETTINGS,
  type WorkspaceWorkloadCell,
  type WorkspaceWorkloadSnapshot,
} from '@mukuroji/contracts'
import {
  createWorkloadOverloadReader,
  type WorkloadOverloadReaderPorts,
  type WorkloadOverloadWeeksInput,
} from './workload-overload-alerts'

/**
 * Builds one weekly cell.
 *
 * @param fromDate - Week start.
 * @param status - Cell status.
 * @param utilizationPercent - Allocation as a percentage of capacity.
 * @param teams - Teams with allocation in the week.
 * @returns The cell.
 */
function cell(
  fromDate: string,
  status: WorkspaceWorkloadCell['status'],
  utilizationPercent: number,
  teams: WorkspaceWorkloadCell['teams'] = [],
): WorkspaceWorkloadCell {
  return {
    fromDate,
    toDate: fromDate,
    label: fromDate,
    capacityMinutes: 2400,
    allocatedMinutes: 24 * utilizationPercent,
    utilizationPercent,
    varianceMinutes: 2400 - 24 * utilizationPercent,
    status,
    teams,
    projects: [],
    hiddenAllocatedMinutes: 0,
  }
}

/**
 * Builds reader sources around a workload read that records its input.
 *
 * @param snapshotMembers - Members the workload read returns.
 * @param overrides - Sources to replace.
 * @returns Sources and the recorded workload inputs.
 */
function sources(
  snapshotMembers: WorkspaceWorkloadSnapshot['members'],
  overrides: Partial<WorkloadOverloadReaderPorts> = {},
) {
  const inputs: WorkloadOverloadWeeksInput[] = []
  const value: WorkloadOverloadReaderPorts = {
    readProfile: async () => ({ status: 'active', calendar: { ...DEFAULT_WORKSPACE_CALENDAR_SETTINGS, publicHolidays: 'japan', holidays: ['2026-12-29'] } }),
    listNationalHolidays: async () => ['2027-01-01'],
    readTeamRosters: async (workspaceId) => [
      {
        workspaceId,
        teamId: 'core-team',
        projects: [
          { projectId: 'api', writers: [{ memberKey: 'dev@example.com' }, { memberKey: 'Api@example.com' }], managerMemberKeys: ['PM@example.com', 'gone@example.com'] },
          { projectId: 'web', writers: [{ memberKey: 'Dev@example.com' }], managerMemberKeys: ['lead@example.com', 'pm@example.com'] },
        ],
      },
      { workspaceId, teamId: 'ops-team', projects: [{ projectId: 'ops', writers: [{ memberKey: 'dev@example.com' }], managerMemberKeys: ['ops@example.com'] }] },
    ],
    // `idle-team` has no Projects and no saved workload state, yet its effort still counts.
    listActiveTeamIds: async () => ['ops-team', 'core-team', 'idle-team'],
    readWorkloadWeeks: async (input) => {
      inputs.push(input)
      return {
        schemaVersion: CAPACITY_PLANNING_SCHEMA_VERSION,
        workspaceId: input.workspaceId,
        fromDate: input.fromDate,
        toDate: input.toDate,
        granularity: 'week',
        teams: [],
        members: snapshotMembers,
        generatedAt: '2026-12-01T00:00:00.000Z',
      }
    },
    // `gone@example.com` left the Workspace.
    listActiveMemberKeys: async () => ['PM@example.com', 'lead@example.com', 'ops@example.com', 'dev@example.com', 'api@example.com', 'outsider@example.com'],
    ...overrides,
  }
  return { value, inputs }
}

describe('createWorkloadOverloadReader', () => {
  test('reads four weeks from the Workspace week start and tells the active managers of each Team the member works in', async () => {
    const { value, inputs } = sources([{
      memberId: 'Dev@Example.com',
      displayName: 'Dev',
      teamIds: ['core-team'],
      cells: [
        cell('2026-11-30', 'over', 125, [{ teamId: 'core-team', allocatedMinutes: 2000 }, { teamId: 'ops-team', allocatedMinutes: 1000 }]),
        cell('2026-12-07', 'balanced', 100),
        cell('2026-12-14', 'over', 100, []),
      ],
      capacityMinutes: 7200,
      allocatedMinutes: 9000,
      overloaded: true,
    }, {
      memberId: 'gone@example.com',
      teamIds: ['core-team'],
      cells: [cell('2026-11-30', 'over', 150, [{ teamId: 'core-team', allocatedMinutes: 3600 }])],
      capacityMinutes: 2400,
      allocatedMinutes: 3600,
      overloaded: true,
    }])

    // Wednesday 2026-12-02 in Japan.
    const overloads = await createWorkloadOverloadReader(value).listOverloads('workspace-1', new Date('2026-12-02T00:00:00.000Z'))

    expect(inputs).toEqual([expect.objectContaining({
      workspaceId: 'workspace-1',
      fromDate: '2026-11-30',
      toDate: '2026-12-27',
      weekStartDay: 1,
      workspaceCalendar: expect.objectContaining({ holidays: ['2026-12-29', '2027-01-01'] }),
      teamIds: ['core-team', 'idle-team', 'ops-team'],
    })])
    expect(overloads).toEqual([
      {
        teamId: 'core-team',
        memberKey: 'dev@example.com',
        displayName: 'Dev',
        weekStart: '2026-11-30',
        utilizationPercent: 125,
        managerMemberKeys: ['lead@example.com', 'pm@example.com'],
      },
      {
        teamId: 'core-team',
        memberKey: 'dev@example.com',
        displayName: 'Dev',
        weekStart: '2026-12-14',
        // Demand on a week without working time reads as 100% but is still over.
        utilizationPercent: 100,
        managerMemberKeys: ['lead@example.com', 'pm@example.com'],
      },
      {
        teamId: 'ops-team',
        memberKey: 'dev@example.com',
        displayName: 'Dev',
        weekStart: '2026-11-30',
        utilizationPercent: 125,
        managerMemberKeys: ['ops@example.com'],
      },
    ])
  })

  test('tells only the managers of the Projects the member belongs to', async () => {
    /**
     * Builds a member who is over capacity in one week of the core Team.
     *
     * @param memberId - Member key of the overloaded member.
     * @returns Workload snapshot member fixture with one over week.
     */
    const over = (memberId: string) => ({
      memberId,
      teamIds: ['core-team'],
      cells: [cell('2026-11-30', 'over', 150, [{ teamId: 'core-team', allocatedMinutes: 3600 }])],
      capacityMinutes: 2400,
      allocatedMinutes: 3600,
      overloaded: true,
    })
    const { value } = sources([over('api@example.com'), over('outsider@example.com')])

    const overloads = await createWorkloadOverloadReader(value).listOverloads('workspace-1', new Date('2026-12-02T00:00:00.000Z'))

    // `lead@example.com` manages only `web`, so cannot see `api@example.com`; nobody manages a
    // Project `outsider@example.com` belongs to.
    expect(overloads).toEqual([expect.objectContaining({ memberKey: 'api@example.com', managerMemberKeys: ['pm@example.com'] })])
  })

  test('skips a Workspace being closed or without Teams', async () => {
    const closed = sources([], { readProfile: async () => ({ status: 'closing', calendar: DEFAULT_WORKSPACE_CALENDAR_SETTINGS }) })
    expect(await createWorkloadOverloadReader(closed.value).listOverloads('workspace-1', new Date())).toEqual([])
    expect(closed.inputs).toEqual([])
    const empty = sources([], { readTeamRosters: async () => [] })
    expect(await createWorkloadOverloadReader(empty.value).listOverloads('workspace-1', new Date())).toEqual([])
    expect(empty.inputs).toEqual([])
  })
})
