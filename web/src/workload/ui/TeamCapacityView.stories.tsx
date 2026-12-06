import type { Meta, StoryObj } from '@storybook/react-vite'
import type { ResourceAssignment, WorkloadCell, WorkloadMemberSummary, WorkloadSnapshot } from '@mukuroji/contracts'
import { createTranslator } from '../../shared/i18n/i18n'
import { createTeamCapacityOverview } from '../model/teamCapacity'
import { TeamCapacityView } from './TeamCapacityView'

const day = { enabled: true, minutes: 480 }
const off = { enabled: false, minutes: 0 }
const weekStarts = ['2026-12-07', '2026-12-14', '2026-12-21', '2026-12-28', '2027-01-04', '2027-01-11']

/**
 * Creates six weekly cells of 40 hours with some weeks changed.
 *
 * @param overrides - Cell fields by week index.
 * @returns Weekly cells.
 */
function cells(overrides: Record<number, Partial<WorkloadCell>>): WorkloadCell[] {
  return weekStarts.map((fromDate, index) => ({
    fromDate, toDate: fromDate, label: fromDate, capacityMinutes: 2400, allocatedMinutes: 1200,
    tentativeAllocatedMinutes: 0, plannedEffortMinutes: 0, actualMinutes: 0, remainingEffortMinutes: 0,
    utilizationPercent: 50, varianceMinutes: 0, status: 'under', ...overrides[index],
  }))
}

/**
 * Creates a member with a weekday schedule.
 *
 * @param memberId - Member key.
 * @param displayName - Name on the row.
 * @param role - Role on the profile.
 * @param fields - Fields to override.
 * @returns Member summary.
 */
function member(memberId: string, displayName: string, role: string, fields: Partial<WorkloadMemberSummary>): WorkloadMemberSummary {
  return {
    memberId, displayName, role, skills: [], timeZone: 'Asia/Tokyo', holidays: [], profileRevision: 1, timeOff: [], tentativeAssignmentCells: {}, absences: [],
    schedule: { monday: day, tuesday: day, wednesday: day, thursday: day, friday: day, saturday: off, sunday: off },
    cells: cells({}), capacityMinutes: 14_400, allocatedMinutes: 7200, plannedEffortMinutes: 0, actualMinutes: 0,
    remainingEffortMinutes: 0, overloaded: false, ...fields,
  }
}

/**
 * Creates an assignment.
 *
 * @param fields - Identity, owner, and fields that differ from a confirmed week.
 * @returns Assignment.
 */
function assignment(fields: Partial<ResourceAssignment> & Pick<ResourceAssignment, 'id' | 'memberId'>): ResourceAssignment {
  return {
    workspaceId: 'workspace-1', teamId: 'team-1', skillIds: [], fromDate: '2026-12-14', toDate: '2026-12-18',
    allocationMinutes: 600, plannedEffortMinutes: 600, confidential: false, status: 'confirmed', revision: 1,
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', ...fields,
  }
}

const snapshot: WorkloadSnapshot = {
  schemaVersion: 1,
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  fromDate: '2026-12-07',
  toDate: '2027-01-17',
  granularity: 'week',
  weekStartDay: 1,
  members: [
    member('hana', '佐藤 花子', 'QA', {
      cells: cells({ 0: { allocatedMinutes: 2700, tentativeAllocatedMinutes: 600 }, 2: { allocatedMinutes: 2300 } }),
      tentativeAssignmentCells: { tentative: [600, 0, 0, 0, 0, 0] },
    }),
    member('ren', '田中 蓮', 'Dev', {
      absences: [{
        fromDate: '2026-12-17',
        toDate: '2026-12-18',
        minutes: 960,
        days: [{ date: '2026-12-17', minutes: 480 }, { date: '2026-12-18', minutes: 480 }],
      }],
      cells: cells({ 1: { capacityMinutes: 1440, allocatedMinutes: 1800, workspaceAllocatedMinutes: 2100 } }),
    }),
  ],
  requests: [{
    id: 'qa', workspaceId: 'workspace-1', teamId: 'team-1', title: '回帰テスト', role: 'QA', skillIds: [],
    fromDate: '2026-12-21', toDate: '2027-01-01', requestedMinutes: 3600, confidential: false, status: 'open',
    revision: 1, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  }],
  assignments: [
    assignment({ id: 'tentative', memberId: 'hana', workItemId: 'CORE-9', status: 'tentative', fromDate: '2026-12-07', toDate: '2026-12-11' }),
    assignment({ id: 'leave-work', memberId: 'ren', workItemId: 'CORE-7' }),
  ],
  redactedAssignmentCount: 0,
  redactedRequestCount: 0,
  unassignedRequestCells: {
    qa: [
      { fromDate: '2026-12-21', toDate: '2026-12-27', minutes: 2100 },
      { fromDate: '2026-12-28', toDate: '2027-01-03', minutes: 1500 },
    ],
  },
  revision: 1,
  generatedAt: '2026-12-07T00:00:00.000Z',
  viewer: { memberId: 'hana', canManage: true },
}

const overview = createTeamCapacityOverview(snapshot, [{ id: 'aoi', name: '鈴木 葵' }])

const meta = {
  title: 'Workload/TeamCapacityView',
  component: TeamCapacityView,
  args: {
    canManage: true,
    isLoading: false,
    isMutationPending: false,
    locale: 'ja',
    overview,
    redactedAssignmentCount: 0,
    t: createTranslator('ja'),
    onChangeAssignmentStatus: () => undefined,
    onMoveAssignment: () => undefined,
    onRetry: () => undefined,
  },
} satisfies Meta<typeof TeamCapacityView>

export default meta

/** Story of the Team capacity view. */
type Story = StoryObj<typeof meta>

/** A manager sees what changes the load, six weeks per member, and the QA shortage. */
export const Manager: Story = {}

/** A member sees the same view without the assignment actions. */
export const Member: Story = { args: { canManage: false } }

/** The phone layout lists each member's weeks in a card. */
export const Phone: Story = { globals: { viewport: { value: 'mobile1', isRotated: false } } }

/** The English dictionary. */
export const English: Story = { args: { locale: 'en', t: createTranslator('en') } }
