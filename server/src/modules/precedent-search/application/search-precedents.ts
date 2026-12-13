import {
  extractWorkspaceAskTerms,
  PRECEDENT_SEARCH_SCHEMA_VERSION,
  type PrecedentSearchResponse,
  type ProjectRetrospective,
} from '@mukuroji/contracts'
import type { PrecedentProjectEntry, PrecedentSearchReader, PrecedentTeamEntry } from './ports/precedent-search-reader'
import { rankPrecedents, type PrecedentCandidate } from './rank-precedents'

/** Teams read at the same time. */
const TEAM_READ_CONCURRENCY = 4

/** Project permissions checked at the same time within one Team. */
const PERMISSION_CHECK_CONCURRENCY = 8

/** Closed Projects of one Team and what the caller may read of them. */
type TeamPrecedentRead = {
  /** Candidates of the Team. */
  candidates: PrecedentCandidate[]
  /** Whether the Team's Work Items were over the read limit and left out. */
  incomplete: boolean
}

/**
 * Finds closed Projects close to a question, limited to what the caller can read (ADR 0136).
 *
 * @param reader - Reads bound to the caller.
 * @param question - Validated question in the caller's words.
 * @returns The ranked precedents, marked incomplete when a Team's Work Items were left out.
 */
export async function searchPrecedents(reader: PrecedentSearchReader, question: string): Promise<PrecedentSearchResponse> {
  // Precedent search has no Work Item key lookup, so words such as ISO-27001 stay search terms.
  const terms = extractWorkspaceAskTerms(question, { keepKeyShapedWords: true })
  if (terms.length === 0) return { schemaVersion: PRECEDENT_SEARCH_SCHEMA_VERSION, terms, precedents: [] }
  const teams = (await reader.listTeams()).filter((team) => team.projects.some(isListedClosed))
  const reads = await mapWithConcurrency(teams, TEAM_READ_CONCURRENCY, (team) => readTeamPrecedents(reader, team))
  const precedents = rankPrecedents(reads.flatMap((read) => read.candidates), terms)
  return {
    schemaVersion: PRECEDENT_SEARCH_SCHEMA_VERSION,
    terms,
    precedents,
    ...(reads.some((read) => read.incomplete) ? { incomplete: true as const } : {}),
  }
}

/**
 * Reads the closed Projects of one Team that the caller can read, with their charters,
 * retrospectives, and Work Items.
 *
 * @param reader - Reads bound to the caller.
 * @param team - Team with at least one closed Project in the directory listing.
 * @returns The Team's candidates.
 */
async function readTeamPrecedents(reader: PrecedentSearchReader, team: PrecedentTeamEntry): Promise<TeamPrecedentRead> {
  const closed = team.projects.filter(isListedClosed)
  const readable = (await mapWithConcurrency(
    closed,
    PERMISSION_CHECK_CONCURRENCY,
    async (project) => (await reader.canReadProject(team.id, project.id)) ? project : undefined,
  )).filter((project) => project !== undefined)
  if (readable.length === 0) return { candidates: [], incomplete: false }
  // One directory read for the Team's charters, rather than one per Project.
  const states = await reader.readProjectCharters(team.id, readable.map((project) => project.id))
  const charters = readable.flatMap((project) => {
    const state = states.get(project.id)
    // The directory listing may be stale; a Project reopened since then is not a precedent.
    return state?.lifecycleState === 'closed' ? [{ project, state }] : []
  })
  if (charters.length === 0) return { candidates: [], incomplete: false }

  const [retrospectives, workItemRead] = await Promise.all([
    reader.listRetrospectives(team.id),
    reader.readWorkItems(team.id, new Set(charters.map(({ project }) => project.id))),
  ])
  const retrospectiveByProject = new Map<string, ProjectRetrospective>(
    retrospectives.map((retrospective) => [retrospective.projectId, retrospective]),
  )
  const candidates = charters.map(({ project, state }): PrecedentCandidate => {
    const retrospective = retrospectiveByProject.get(project.id)
    const workItems = workItemRead.byProject?.get(project.id)
    const { charter } = state
    return {
      teamId: team.id,
      projectId: project.id,
      name: project.name,
      ...(project.otherNames?.length ? { otherNames: project.otherNames } : {}),
      tags: charter.tags,
      ...(charter.purpose ? { purpose: charter.purpose } : {}),
      ...(charter.description ? { description: charter.description } : {}),
      ...(charter.plannedStartDate ? { plannedStartDate: charter.plannedStartDate } : {}),
      ...(charter.plannedEndDate ? { plannedEndDate: charter.plannedEndDate } : {}),
      ...(retrospective ? { retrospective } : {}),
      ...(workItems ? { workItems } : {}),
    }
  })
  return { candidates, incomplete: workItemRead.byProject === undefined }
}

/**
 * Reports whether the directory listing shows a Project as closed.
 *
 * @param project - Listed Project.
 * @returns Whether it is listed as closed.
 */
function isListedClosed(project: PrecedentProjectEntry): boolean {
  return project.lifecycleState === 'closed'
}

/**
 * Maps values with at most a fixed number of calls in flight, keeping the input order. When a call
 * rejects, no new call starts and the returned promise rejects with that error.
 *
 * @param values - Values to map.
 * @param concurrency - Largest number of calls in flight.
 * @param map - Asynchronous mapping.
 * @returns Mapped values in input order.
 */
async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  map: (value: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = []
  const entries = values.entries()
  let failed = false
  /** Maps values taken from the shared iterator until none remain or a call rejects. */
  const work = async () => {
    for (const [index, value] of entries) {
      if (failed) return
      try {
        results[index] = await map(value)
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, work))
  return results
}
