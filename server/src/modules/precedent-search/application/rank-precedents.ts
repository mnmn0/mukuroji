import {
  PRECEDENT_MATCH_FIELDS,
  PRECEDENT_MATCH_TEXT_MAX_LENGTH,
  PRECEDENT_MAX_MATCHED_WORK_ITEMS,
  PRECEDENT_MAX_MATCHES,
  PRECEDENT_SEARCH_MAX_RESULTS,
  type Precedent,
  type PrecedentMatch,
  type PrecedentMatchField,
  type PrecedentWorkItem,
  type ProjectRetrospective,
  type WorkflowStatusCategory,
} from '@mukuroji/contracts'

/** Work Item of a closed Project, as far as precedent search needs it. */
export type PrecedentWorkItemSource = {
  /** Work Item ID. */
  id: string
  /** Title. */
  title: string
  /** Status category; only `completed` Work Items are offered as matches. */
  statusCategory: WorkflowStatusCategory
  /** Actual start date in `YYYY-MM-DD`, when recorded. */
  actualStartDate?: string
  /** Actual end date in `YYYY-MM-DD`, when recorded. */
  actualEndDate?: string
}

/** One closed Project the caller can read, with what precedent search compares. */
export type PrecedentCandidate = {
  /** Team that owns the Project. */
  teamId: string
  /** Project ID. */
  projectId: string
  /** Project name, as shown in the results. */
  name: string
  /** The Project's names in the other languages, compared like its name. */
  otherNames?: readonly string[]
  /** Charter tags. */
  tags: readonly string[]
  /** Charter purpose. */
  purpose?: string
  /** Charter description. */
  description?: string
  /** Charter planned start date. */
  plannedStartDate?: string
  /** Charter planned end date. */
  plannedEndDate?: string
  /** Retrospective, when one was saved (ADR 0130). */
  retrospective?: ProjectRetrospective
  /** Work Items the caller can read; undefined when the Team was over the read limit. */
  workItems?: readonly PrecedentWorkItemSource[]
}

/** How much a term found in each place counts; names and tags say most about what a Project was. */
const FIELD_WEIGHTS: Record<PrecedentMatchField, number> = {
  name: 3,
  tag: 3,
  purpose: 2,
  description: 2,
  summary: 2,
  lesson: 2,
  'work-item': 1,
}

/** Characters kept before a found term, so the excerpt shows the term with its context. */
const EXCERPT_LEAD = 40

/**
 * Normalizes text the same way question terms are normalized (NFKC, lower case).
 *
 * @param text - Text.
 * @returns Normalized text.
 */
function normalize(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase()
}

/**
 * Cuts text around a found term.
 *
 * The term is looked up again in the text as shown (NFKC, runs of whitespace as one space), so
 * collapsed whitespace or normalization cannot move the excerpt away from it.
 *
 * @param text - Text the term was found in.
 * @param term - Normalized term that was found.
 * @returns At most {@link PRECEDENT_MATCH_TEXT_MAX_LENGTH} characters, with an ellipsis where cut.
 */
function excerpt(text: string, term: string): string {
  const flat = text.normalize('NFKC').replace(/\s+/gu, ' ').trim()
  if (flat.length <= PRECEDENT_MATCH_TEXT_MAX_LENGTH) return flat
  const index = Math.max(0, flat.toLocaleLowerCase().indexOf(term))
  const start = Math.max(0, Math.min(index - EXCERPT_LEAD, flat.length - PRECEDENT_MATCH_TEXT_MAX_LENGTH + 1))
  const end = start + PRECEDENT_MATCH_TEXT_MAX_LENGTH - (start > 0 ? 2 : 1)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}…`
}

/**
 * Lists the texts of a candidate by field, in the order a reason shows them.
 *
 * @param candidate - Closed Project.
 * @returns Field and text pairs; Work Item titles only of completed Work Items.
 */
function listTexts(candidate: PrecedentCandidate): { field: PrecedentMatchField, text: string }[] {
  const texts: { field: PrecedentMatchField, text: string }[] = [{ field: 'name', text: candidate.name }]
  for (const name of candidate.otherNames ?? []) {
    if (name !== candidate.name) texts.push({ field: 'name', text: name })
  }
  for (const tag of candidate.tags) texts.push({ field: 'tag', text: tag })
  if (candidate.purpose) texts.push({ field: 'purpose', text: candidate.purpose })
  if (candidate.description) texts.push({ field: 'description', text: candidate.description })
  if (candidate.retrospective?.summary) texts.push({ field: 'summary', text: candidate.retrospective.summary })
  for (const lesson of candidate.retrospective?.lessons ?? []) texts.push({ field: 'lesson', text: lesson.text })
  return texts
}

/**
 * Builds the application-relative location of a Project or one of its Work Items.
 *
 * @param teamId - Team ID.
 * @param projectId - Project ID.
 * @param workItemId - Work Item ID, for a Work Item link.
 * @returns Path of the Project's task screen.
 */
function projectHref(teamId: string, projectId: string, workItemId?: string): string {
  const query = new URLSearchParams({ teamId, ...(workItemId ? { issueId: workItemId } : {}) })
  return `/projects/${encodeURIComponent(projectId)}/plan?${query.toString()}`
}

/** A candidate with its score and reasons. */
type ScoredPrecedent = {
  /** Sum of the best weight of each term found. */
  score: number
  /** The precedent returned to the caller. */
  precedent: Precedent
}

/**
 * Compares one closed Project with the question's terms.
 *
 * @param candidate - Closed Project.
 * @param terms - Normalized question terms.
 * @returns The scored precedent, or undefined when no term was found.
 */
function scoreCandidate(candidate: PrecedentCandidate, terms: readonly string[]): ScoredPrecedent | undefined {
  const texts = listTexts(candidate)
  const matches: PrecedentMatch[] = []
  const bestWeightByTerm = new Map<string, number>()
  for (const term of terms) {
    for (const { field, text } of texts) {
      if (!normalize(text).includes(term)) continue
      matches.push({ field, term, text: excerpt(text, term) })
      bestWeightByTerm.set(term, Math.max(bestWeightByTerm.get(term) ?? 0, FIELD_WEIGHTS[field]))
      break
    }
  }
  const workItems = candidate.workItems
  const completed = workItems?.filter((workItem) => workItem.statusCategory === 'completed') ?? []
  const matchedWorkItems: PrecedentWorkItem[] = []
  for (const workItem of completed) {
    const title = normalize(workItem.title)
    const found = terms.filter((term) => title.includes(term))
    if (found.length === 0) continue
    for (const term of found) bestWeightByTerm.set(term, Math.max(bestWeightByTerm.get(term) ?? 0, FIELD_WEIGHTS['work-item']))
    if (matchedWorkItems.length < PRECEDENT_MAX_MATCHED_WORK_ITEMS) {
      matchedWorkItems.push({
        workItemId: workItem.id,
        title: workItem.title,
        href: projectHref(candidate.teamId, candidate.projectId, workItem.id),
      })
    }
    const [firstTerm] = found
    if (firstTerm && !matches.some((match) => match.term === firstTerm)) {
      matches.push({ field: 'work-item', term: firstTerm, text: excerpt(workItem.title, firstTerm) })
    }
  }
  const score = [...bestWeightByTerm.values()].reduce((sum, weight) => sum + weight, 0)
  if (score === 0) return undefined
  matches.sort((left, right) =>
    PRECEDENT_MATCH_FIELDS.indexOf(left.field) - PRECEDENT_MATCH_FIELDS.indexOf(right.field))
  const retrospective = candidate.retrospective
  return {
    score,
    precedent: {
      teamId: candidate.teamId,
      projectId: candidate.projectId,
      name: candidate.name,
      href: projectHref(candidate.teamId, candidate.projectId),
      tags: [...candidate.tags],
      ...(candidate.plannedStartDate ? { plannedStartDate: candidate.plannedStartDate } : {}),
      ...(candidate.plannedEndDate ? { plannedEndDate: candidate.plannedEndDate } : {}),
      matches: matches.slice(0, PRECEDENT_MAX_MATCHES),
      matchedWorkItems,
      records: {
        retrospective: retrospective?.status === 'confirmed' ? 'confirmed' : 'unconfirmed',
        lessonCount: retrospective?.lessons.length ?? 0,
        ...(workItems
          ? {
              workItemCount: workItems.length,
              completedWorkItemCount: completed.length,
              actualDatesCount: workItems.filter((workItem) => workItem.actualStartDate || workItem.actualEndDate).length,
            }
          : {}),
      },
    },
  }
}

/**
 * Orders closed Projects by how close they are to the question (ADR 0136): each term counts once,
 * at the weight of the best place it was found, names and tags first. Ties go to the latest planned end, since
 * no record keeps when a Project was closed.
 *
 * @param candidates - Closed Projects the caller can read.
 * @param terms - Normalized question terms.
 * @returns At most {@link PRECEDENT_SEARCH_MAX_RESULTS} precedents, closest first.
 */
export function rankPrecedents(candidates: readonly PrecedentCandidate[], terms: readonly string[]): Precedent[] {
  if (terms.length === 0) return []
  return candidates
    .map((candidate) => scoreCandidate(candidate, terms))
    .filter((scored) => scored !== undefined)
    .sort((left, right) =>
      right.score - left.score ||
      (right.precedent.plannedEndDate ?? '').localeCompare(left.precedent.plannedEndDate ?? '') ||
      left.precedent.name.localeCompare(right.precedent.name))
    .slice(0, PRECEDENT_SEARCH_MAX_RESULTS)
    .map(({ precedent }) => precedent)
}
