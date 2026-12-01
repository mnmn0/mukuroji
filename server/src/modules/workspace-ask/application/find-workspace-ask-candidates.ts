import {
  extractWorkspaceAskTerms,
  findWorkspaceAskWorkItemKey,
  WORKSPACE_ASK_MAX_CANDIDATES,
  WORKSPACE_ASK_SCHEMA_VERSION,
  type WorkspaceAskCandidate,
  type WorkspaceAskCandidatesResponse,
} from '@mukuroji/contracts'
import type {
  WorkspaceAskPorts,
  WorkspaceAskScoredCandidate,
  WorkspaceAskSearchHit,
} from './ports/workspace-ask-ports'

/** Search terms looked up in Workspace search, one search each; the longest terms are kept. */
const WORKSPACE_SEARCH_TERM_LIMIT = 4

/** Workspace search results read for each term. */
const WORKSPACE_SEARCH_RESULTS_PER_TERM = 10

/** Search hits read at the same time when turning hits into candidates. */
const SEARCH_HIT_READ_CONCURRENCY = 10

/** Slack messages that mention a named Work Item key, newest first. */
const KEY_SLACK_MESSAGE_LIMIT = 5

/** Slack messages matched by search terms. */
const TERM_SLACK_MESSAGE_LIMIT = 8

/**
 * Builds the identity used to drop a source found twice.
 *
 * @param candidate - Candidate.
 * @returns Identity string.
 */
function candidateIdentity(candidate: WorkspaceAskCandidate): string {
  const { source } = candidate
  if (source.type === 'work-item') return JSON.stringify([source.type, source.teamId, source.workItemId])
  if (source.type === 'work-item-comment') {
    return JSON.stringify([source.type, source.teamId, source.workItemId, source.commentId])
  }
  if (source.type === 'document') return JSON.stringify([source.type, source.documentId])
  return JSON.stringify([source.type, source.channelId, source.ts])
}

/**
 * Finds the sources a question may be answered from, limited to what the caller can read now
 * (ADR 0124). A Work Item key in the question brings that Work Item and the Slack messages that
 * mention it first; the question's terms then search Work Items, comments, Documents, and Slack,
 * ordered by the number of terms each source matched and then by recency. No AI provider is
 * called.
 *
 * @param question - Question in the caller's words.
 * @param ports - Reads evaluated with the caller's permissions.
 * @returns Candidates, best first, at most {@link WORKSPACE_ASK_MAX_CANDIDATES}.
 */
export async function findWorkspaceAskCandidates(
  question: string,
  ports: WorkspaceAskPorts,
): Promise<WorkspaceAskCandidatesResponse> {
  const terms = extractWorkspaceAskTerms(question)
  const key = findWorkspaceAskWorkItemKey(question)
  const first: WorkspaceAskCandidate[] = []
  let workItemKey: string | undefined
  if (key) {
    const location = await ports.resolveWorkItemKey(key)
    const workItem = location ? await ports.readWorkItem(location.teamId, location.workItemId) : undefined
    if (location && workItem) {
      workItemKey = location.key
      first.push(workItem, ...await ports.listKeySlackMessages(location.key, KEY_SLACK_MESSAGE_LIMIT))
    }
  }

  const scored: WorkspaceAskScoredCandidate[] = []
  let incomplete = false
  if (terms.length > 0) {
    const hits = new Map<string, { hit: WorkspaceAskSearchHit, score: number }>()
    // Workspace and Slack are scored on the same terms, so a matched-term count means the same
    // thing for every kind of source.
    const searchedTerms = terms.slice(0, WORKSPACE_SEARCH_TERM_LIMIT)
    for (const term of searchedTerms) {
      const page = await ports.searchWorkspace(term, WORKSPACE_SEARCH_RESULTS_PER_TERM)
      if (page.incomplete) incomplete = true
      for (const hit of page.hits) {
        const counted = hits.get(hit.identity)
        if (counted) counted.score += 1
        else hits.set(hit.identity, { hit, score: 1 })
      }
    }
    // Read every hit (at most WORKSPACE_SEARCH_TERM_LIMIT × WORKSPACE_SEARCH_RESULTS_PER_TERM for
    // each kind the caller reads with its own permission) before ranking, so a tie on matched
    // terms is broken by recency rather than by search order.
    const counted = [...hits.values()]
    for (let offset = 0; offset < counted.length; offset += SEARCH_HIT_READ_CONCURRENCY) {
      const batch = counted.slice(offset, offset + SEARCH_HIT_READ_CONCURRENCY)
      const candidates = await Promise.all(batch.map(({ hit }) => ports.readSearchHit(hit)))
      candidates.forEach((candidate, index) => {
        const score = batch[index]?.score
        if (candidate && score !== undefined) scored.push({ candidate, score })
      })
    }
    scored.push(...await ports.searchSlack(searchedTerms, TERM_SLACK_MESSAGE_LIMIT))
  }

  const ordered = [
    ...first,
    ...scored
      .sort((left, right) =>
        right.score - left.score ||
        (right.candidate.occurredAt ?? '').localeCompare(left.candidate.occurredAt ?? ''))
      .map(({ candidate }) => candidate),
  ]
  const seen = new Set<string>()
  const candidates: WorkspaceAskCandidate[] = []
  for (const candidate of ordered) {
    const identity = candidateIdentity(candidate)
    if (seen.has(identity)) continue
    seen.add(identity)
    candidates.push(candidate)
    if (candidates.length >= WORKSPACE_ASK_MAX_CANDIDATES) break
  }
  return {
    schemaVersion: WORKSPACE_ASK_SCHEMA_VERSION,
    ...(workItemKey ? { workItemKey } : {}),
    terms,
    candidates,
    ...(incomplete ? { incomplete: true as const } : {}),
  }
}
