import {
  PROJECT_PRECEDENT_MAX_LINK_READS,
  PROJECT_PRECEDENT_MAX_LINKS,
  PROJECT_PRECEDENT_MAX_UPDATES,
  PROJECT_PRECEDENT_MAX_WORK_ITEMS,
  PROJECT_PRECEDENT_SCHEMA_VERSION,
  type ProjectPrecedentResponse,
} from '@mukuroji/contracts'
import { buildProjectProcedure } from './build-project-procedure'
import type { ProjectPrecedentReader } from './ports/project-precedent-reader'

/** Identifies the Project a procedure is read for. */
export type ProjectPrecedentTarget = {
  /** Team that owns the Project. */
  teamId: string
  /** Project ID. */
  projectId: string
}

/**
 * Rebuilds a past Project's procedure from the records the caller can see (#865, ADR 0136).
 *
 * The caller is authorized first; a Team the caller cannot read and a Project the caller may not
 * see fail before any record is read. The procedure is marked incomplete when the Work Items, the
 * links, or the status updates were over their read limits, or when the Project has more Work Items
 * than one procedure places.
 *
 * @param reader - Reads bound to the caller and the Project.
 * @param target - Team and Project.
 * @returns The procedure.
 */
export async function readProjectPrecedent(
  reader: ProjectPrecedentReader,
  target: ProjectPrecedentTarget,
): Promise<ProjectPrecedentResponse> {
  const project = await reader.requireProject()
  const [charter, retrospective, decisions, stumbles, updates, workItems, members] = await Promise.all([
    reader.readCharter(),
    reader.readRetrospective(),
    reader.listDecisions(),
    reader.listStumbles(),
    reader.readUpdates(PROJECT_PRECEDENT_MAX_UPDATES),
    reader.readWorkItems(),
    reader.readMembers(),
  ])
  // A prefix of the WBS (depth-first) order keeps every placed Work Item's parent.
  const placedWorkItems = workItems.value.slice(0, PROJECT_PRECEDENT_MAX_WORK_ITEMS)
  const linkedWorkItems = placedWorkItems.slice(0, PROJECT_PRECEDENT_MAX_LINK_READS)
  const { links, truncated: linksTruncated } = limitLinks(linkedWorkItems, await reader.readLinks(linkedWorkItems))
  const procedure = buildProjectProcedure({
    teamId: target.teamId,
    projectId: target.projectId,
    workItems: placedWorkItems,
    decisions: decisions.filter((decision) => !decision.withdrawn),
    stumbles,
    updates: updates.value,
    links,
    members,
  })
  const { purpose, tags } = charter.charter
  const incomplete = workItems.incomplete || updates.incomplete || linksTruncated ||
    workItems.value.length > linkedWorkItems.length
  return {
    schemaVersion: PROJECT_PRECEDENT_SCHEMA_VERSION,
    teamId: target.teamId,
    projectId: target.projectId,
    name: project.name,
    tags: [...tags],
    ...(purpose ? { purpose } : {}),
    closed: project.lifecycleState === 'closed',
    retrospective: retrospective?.status === 'confirmed' ? 'confirmed' : 'unconfirmed',
    ...(retrospective?.summary ? { summary: retrospective.summary } : {}),
    lessons: (retrospective?.lessons ?? []).map((lesson) => ({ kind: lesson.kind, text: lesson.text })),
    ...procedure,
    ...(incomplete ? { incomplete: true as const } : {}),
  }
}

/**
 * Keeps at most `PROJECT_PRECEDENT_MAX_LINKS` links, taking Work Items in WBS order.
 *
 * @param workItems - Work Items whose links were read, in WBS order.
 * @param links - Links by Work Item ID.
 * @returns The kept links and whether some were left out.
 */
function limitLinks<Link>(
  workItems: readonly { id: string }[],
  links: ReadonlyMap<string, readonly Link[]>,
): { links: ReadonlyMap<string, readonly Link[]>; truncated: boolean } {
  const kept = new Map<string, readonly Link[]>()
  let remaining = PROJECT_PRECEDENT_MAX_LINKS
  let truncated = false
  for (const { id } of workItems) {
    const own = links.get(id)
    if (!own) continue
    if (own.length > remaining) truncated = true
    kept.set(id, own.slice(0, remaining))
    remaining = Math.max(0, remaining - own.length)
  }
  return { links: kept, truncated }
}
