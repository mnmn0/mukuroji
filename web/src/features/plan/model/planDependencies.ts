import type { PlanningSnapshot, ScheduleDependencyType, WorkItemDependencyEndpoint } from '@mukuroji/contracts'
import {
  createWorkItemDependencyEndpointKey,
  createWorkItemDependencyRows,
} from '../../../work-items/model/workItemDependencies'
import type { PlanRow } from './planRows'

/** One dependency drawn as an arrow between two plan lines. */
export type PlanDependencyArrow = {
  /** Canonical dependency ID. */
  dependencyId: string
  /** Endpoint key of the line the arrow leaves. */
  predecessorKey: string
  /** Endpoint key of the line the arrow points at. */
  successorKey: string
  /** Edge of the predecessor's bar the arrow leaves from. */
  from: PlanBarEdge
  /** Edge of the successor's bar the arrow points at. */
  to: PlanBarEdge
  /** Whether the dependency is on the critical path. */
  critical: boolean
  /** Whether the dependency's rule is broken by the current dates. */
  conflict: boolean
}

/** The start or the end of a bar. */
export type PlanBarEdge = 'start' | 'end'

/** A point in the pixel space of the plan lines. */
export type PlanPoint = {
  /** Horizontal offset. */
  x: number
  /** Vertical offset. */
  y: number
}

/**
 * Builds the key a plan line is known by in the dependency graph.
 *
 * @param row - Plan line.
 * @returns The Team/Work Item endpoint key.
 */
export function createPlanRowDependencyKey(row: Pick<PlanRow, 'workItem'>): string {
  return createWorkItemDependencyEndpointKey({ teamId: row.workItem.teamId, workItemId: row.workItem.id })
}

/**
 * Lists the plan lines' Work Items as dependency endpoints, so the dependency list and new
 * dependencies stay within the plan.
 *
 * @param rows - Plan lines.
 * @returns One endpoint per line.
 */
export function listPlanDependencyEndpoints(rows: readonly PlanRow[]): WorkItemDependencyEndpoint[] {
  return rows.map((row) => ({ teamId: row.workItem.teamId, workItemId: row.workItem.id }))
}

/**
 * Tells which edge of a bar a dependency joins.
 *
 * @param type - Dependency type.
 * @param endpoint - Side of the dependency.
 * @returns `start` when the type names the start of that side, `end` otherwise.
 */
export function resolvePlanDependencyEdge(
  type: ScheduleDependencyType,
  endpoint: 'predecessor' | 'successor',
): PlanBarEdge {
  const usesStart = endpoint === 'predecessor'
    ? type === 'start-to-start' || type === 'start-to-finish'
    : type === 'finish-to-start' || type === 'start-to-start'
  return usesStart ? 'start' : 'end'
}

/**
 * Lists the dependencies whose two Work Items are both scheduled plan lines, as arrows. A
 * dependency with one side outside the plan has no arrow; the line's chips and the dependency
 * list name it instead.
 *
 * @param snapshot - Planning snapshot holding the dependency graph.
 * @param rows - Plan lines in display order.
 * @returns Arrows in the graph's order.
 */
export function listPlanDependencyArrows(
  snapshot: PlanningSnapshot | undefined,
  rows: readonly PlanRow[],
): PlanDependencyArrow[] {
  const scheduled = new Set(rows.filter((row) => row.planned).map(createPlanRowDependencyKey))
  return createWorkItemDependencyRows(snapshot).flatMap((row) => {
    const predecessorKey = createWorkItemDependencyEndpointKey(row.dependency.predecessor)
    const successorKey = createWorkItemDependencyEndpointKey(row.dependency.successor)
    if (!scheduled.has(predecessorKey) || !scheduled.has(successorKey)) return []
    return [{
      dependencyId: row.dependency.id,
      predecessorKey,
      successorKey,
      from: resolvePlanDependencyEdge(row.dependency.type, 'predecessor'),
      to: resolvePlanDependencyEdge(row.dependency.type, 'successor'),
      critical: row.critical,
      conflict: row.conflicts.length > 0,
    }]
  })
}

/** How far an arrow runs out sideways from a bar before it turns. */
const PLAN_ARROW_STUB = 10

/**
 * Draws an arrow between two bar edges as right-angled segments: out of the predecessor,
 * across to the successor's line, and into the successor from the side the edge faces.
 *
 * @param from - Point on the predecessor's bar.
 * @param fromEdge - Edge of the predecessor's bar the point is on.
 * @param to - Point on the successor's bar.
 * @param toEdge - Edge of the successor's bar the point is on.
 * @returns An SVG path.
 */
export function createPlanDependencyPath(
  from: PlanPoint,
  fromEdge: PlanBarEdge,
  to: PlanPoint,
  toEdge: PlanBarEdge,
): string {
  const leaveX = fromEdge === 'end' ? from.x + PLAN_ARROW_STUB : from.x - PLAN_ARROW_STUB
  const enterX = toEdge === 'start' ? to.x - PLAN_ARROW_STUB : to.x + PLAN_ARROW_STUB
  const midY = (from.y + to.y) / 2
  return [
    `M ${round(from.x)} ${round(from.y)}`,
    `H ${round(leaveX)}`,
    `V ${round(midY)}`,
    `H ${round(enterX)}`,
    `V ${round(to.y)}`,
    `H ${round(to.x)}`,
  ].join(' ')
}

/**
 * Rounds a coordinate to a tenth of a pixel, so paths stay short and stable.
 *
 * @param value - Coordinate.
 * @returns The rounded coordinate.
 */
function round(value: number): number {
  return Math.round(value * 10) / 10
}
