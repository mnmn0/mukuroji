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

/**
 * Largest procedure body sent, in UTF-8 bytes once escaped as the string the Lambda response
 * carries it in, kept well under the 6 MB synchronous Lambda response limit (ADR 0024) with
 * room for headers.
 */
export const PROCEDURE_RESPONSE_BYTE_BUDGET = 4 * 1024 * 1024

/** Identifies the Project a procedure is read for. */
export type ProjectPrecedentTarget = {
  /** Team that owns the Project. */
  teamId: string
  /** Project ID. */
  projectId: string
}

/** How a procedure is read. */
export type ReadProjectPrecedentOptions = {
  /** Whether Work Items and records are trimmed to fit the API response; true when left out. */
  fitResponse?: boolean
}

/**
 * Rebuilds a past Project's procedure from the records the caller can see (#865, ADR 0136).
 *
 * The caller is authorized first; a Team the caller cannot read and a Project the caller may not
 * see fail before any record is read. The procedure is marked incomplete when the Work Items, the
 * links, or the status updates were over their read limits, when the Project has more Work Items
 * than one procedure places, or when records were left out to keep the body within
 * `PROCEDURE_RESPONSE_BYTE_BUDGET`.
 *
 * @param reader - Reads bound to the caller and the Project.
 * @param target - Team and Project.
 * @param options - `fitResponse: false` keeps every placed Work Item and record instead of
 *   trimming them to the response size, for a caller that does not send the procedure as a body.
 * @returns The procedure.
 */
export async function readProjectPrecedent(
  reader: ProjectPrecedentReader,
  target: ProjectPrecedentTarget,
  options: ReadProjectPrecedentOptions = {},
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
  const readableWorkItems = workItems.value.slice(0, PROJECT_PRECEDENT_MAX_WORK_ITEMS)
  const readLinks = await reader.readLinks(readableWorkItems.slice(0, PROJECT_PRECEDENT_MAX_LINK_READS))
  const keptDecisions = decisions.filter((decision) => !decision.withdrawn)
  const { purpose, tags } = charter.charter
  const readIncomplete = workItems.incomplete || updates.incomplete
  /**
   * Builds the response from the first records that fit the given limits.
   *
   * @param workItemLimit - Most Work Items placed, as a WBS-order prefix that keeps parents.
   * @param recordLimit - Most decisions, log entries, and status updates kept.
   * @returns The response, marked incomplete when anything read was left out.
   */
  const build = (workItemLimit: number, recordLimit: number): ProjectPrecedentResponse => {
    const placedWorkItems = readableWorkItems.slice(0, workItemLimit)
    const linkedWorkItems = placedWorkItems.slice(0, PROJECT_PRECEDENT_MAX_LINK_READS)
    const { links, truncated: linksTruncated } = limitLinks(linkedWorkItems, readLinks)
    const procedure = buildProjectProcedure({
      teamId: target.teamId,
      projectId: target.projectId,
      workItems: placedWorkItems,
      decisions: keptDecisions.slice(0, recordLimit),
      stumbles: stumbles.slice(0, recordLimit),
      updates: updates.value.slice(0, recordLimit),
      links,
      members,
    })
    const incomplete = readIncomplete || linksTruncated ||
      workItems.value.length > linkedWorkItems.length ||
      keptDecisions.length > recordLimit || stumbles.length > recordLimit || updates.value.length > recordLimit
    return {
      schemaVersion: PROJECT_PRECEDENT_SCHEMA_VERSION,
      teamId: target.teamId,
      projectId: target.projectId,
      name: project.name,
      tags: [...tags],
      ...(purpose ? { purpose } : {}),
      // The charter is read consistently, so a Project reopened just now is not taken as closed.
      closed: (charter.lifecycleState ?? project.lifecycleState) === 'closed',
      retrospective: retrospective?.status === 'confirmed' ? 'confirmed' : 'unconfirmed',
      ...(retrospective?.summary ? { summary: retrospective.summary } : {}),
      lessons: (retrospective?.lessons ?? []).map((lesson) => ({ kind: lesson.kind, text: lesson.text })),
      ...procedure,
      ...(incomplete ? { incomplete: true as const } : {}),
    }
  }
  // Counts alone cannot bound the body, so the serialized size is checked: Work Items are halved
  // first, then the other records, until the procedure fits.
  let workItemLimit = readableWorkItems.length
  let recordLimit = Math.max(keptDecisions.length, stumbles.length, updates.value.length)
  if (options.fitResponse === false) return build(workItemLimit, recordLimit)
  for (;;) {
    const response = build(workItemLimit, recordLimit)
    if (serializedProcedureBytes(response) <= PROCEDURE_RESPONSE_BYTE_BUDGET) return response
    if (workItemLimit > 0) workItemLimit = Math.floor(workItemLimit / 2)
    else if (recordLimit > 0) recordLimit = Math.floor(recordLimit / 2)
    else return response
  }
}

/**
 * Measures a response as the Lambda response carries it: the JSON body escaped again as a
 * JSON string, so quotes and backslashes count twice.
 *
 * @param response - Response body.
 * @returns UTF-8 size of the escaped body in bytes.
 */
export function serializedProcedureBytes(response: ProjectPrecedentResponse): number {
  return new TextEncoder().encode(JSON.stringify(JSON.stringify(response))).byteLength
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
