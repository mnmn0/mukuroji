import { describe, expect, test } from 'bun:test'
import {
  CAPACITY_PLANNING_SCHEMA_VERSION,
  DEFAULT_WORKSPACE_CALENDAR_SETTINGS,
  type WorkspaceWorkloadCell,
  type WorkspaceWorkloadSnapshot,
} from '@mukuroji/contracts'
import type { WorkspaceWorkloadSnapshotInput } from '../../modules/capacity-planning'
import { createWorkloadOverloadReader, type WorkloadOverloadReaderSources } from './workload-overload-alerts'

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
  overrides: Partial<WorkloadOverloadReaderSources> = {},
) {
  const inputs: WorkspaceWorkloadSnapshotInput[] = []
  const value: WorkloadOverloadReaderSources = {
    readProfile: async () => ({ status: 'active', calendar: { ...DEFAULT_WORKSPACE_CALENDAR_SETTINGS, publicHolidays: 'japan', holidays: ['2026-12-29'] } }),
    listNationalHolidays: async () => ['2027-01-01'],
    readTeamRosters: async (workspaceId) => [
      {
        workspaceId,
        teamId: 'core-team',
        projects: [
          { projectId: 'api', writers: [], managerMemberKeys: ['PM@example.com', 'gone@example.com'] },
          { projectId: 'web', writers: [], managerMemberKeys: ['lead@example.com', 'pm@example.com'] },
        ],
      },
      { workspaceId, teamId: 'ops-team', projects: [{ projectId: 'ops', writers: [], managerMemberKeys: ['ops@example.com'] }] },
    ],
    readWorkspaceWorkload: async (input) => {
      inputs.push(input)
      return {
        schemaVersion: CAPACITY_PLANNING_SCHEMA_VERSION,
        workspaceId: input.workspaceId,
        fromDate: input.fromDate,
        toDate: input.toDate,
        granularity: input.granularity,
        teams: [],
        members: snapshotMembers,
        generatedAt: '2026-12-01T00:00:00.000Z',
      }
    },
    listWorkspaceMembers: async () => [
      { memberKey: 'pm@example.com', status: 'active' },
      { memberKey: 'lead@example.com', status: 'active' },
      { memberKey: 'ops@example.com', status: 'active' },
      { memberKey: 'gone@example.com', status: 'deactivated' },
      { memberKey: 'dev@example.com', status: 'active' },
    ],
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
      granularity: 'week',
      weekStartDay: 1,
      workspaceCalendar: expect.objectContaining({ holidays: ['2026-12-29', '2027-01-01'] }),
      teams: [
        { teamId: 'core-team', name: 'core-team', canViewConfidential: true },
        { teamId: 'ops-team', name: 'ops-team', canViewConfidential: true },
      ],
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
        utilizationPercent: 101,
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

  test('skips a Workspace being closed or without Teams', async () => {
    const closed = sources([], { readProfile: async () => ({ status: 'closing', calendar: DEFAULT_WORKSPACE_CALENDAR_SETTINGS }) })
    expect(await createWorkloadOverloadReader(closed.value).listOverloads('workspace-1', new Date())).toEqual([])
    expect(closed.inputs).toEqual([])
    const empty = sources([], { readTeamRosters: async () => [] })
    expect(await createWorkloadOverloadReader(empty.value).listOverloads('workspace-1', new Date())).toEqual([])
    expect(empty.inputs).toEqual([])
  })
})
