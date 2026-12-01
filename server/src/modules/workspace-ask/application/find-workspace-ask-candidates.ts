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

/** GitHub items that mention a named Work Item key, best matched and newest first. */
const KEY_GITHUB_ACTIVITY_LIMIT = 4

/** Best-matched Work Items whose GitHub items are compared with the question's terms. */
const TERM_GITHUB_WORK_ITEM_LIMIT = 3

/** GitHub items kept for each of those Work Items. */
const TERM_GITHUB_ACTIVITY_PER_WORK_ITEM = 3

/**
 * Orders scored candidates by matched terms, then by recency.
 *
 * @param left - One candidate.
 * @param right - Another candidate.
 * @returns Sort order, best first.
 */
function compareScored(left: WorkspaceAskScoredCandidate, right: WorkspaceAskScoredCandidate): number {
  return right.score - left.score ||
    (right.candidate.occurredAt ?? '').localeCompare(left.candidate.occurredAt ?? '')
}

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
  if (source.type === 'github-activity') {
    return JSON.stringify([source.type, source.repositoryId, source.itemType, source.itemId])
  }
  return JSON.stringify([source.type, source.channelId, source.ts])
}

/**
 * Finds the sources a question may be answered from, limited to what the caller can read now
 * (ADR 0124, 0128). A Work Item key in the question brings that Work Item and the Slack messages
 * and GitHub items that mention it first; the question's terms then search Work Items, comments,
 * Documents, and Slack, and compare the GitHub items of the best-matched Work Items, ordered by the
 * number of terms each source matched and then by recency. GitHub items are reached only through
 * Work Item keys, as no index searches their text. No AI provider is called.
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
  let incomplete = false
  let keyWorkItem: WorkspaceAskCandidate | undefined
  if (key) {
    const location = await ports.resolveWorkItemKey(key)
    const workItem = location ? await ports.readWorkItem(location.teamId, location.workItemId) : undefined
    if (location && workItem) {
      workItemKey = location.key
      keyWorkItem = workItem
      first.push(workItem, ...await ports.listKeySlackMessages(location.key, KEY_SLACK_MESSAGE_LIMIT))
      const github = await ports.listWorkItemGitHubActivity(location.teamId, location.workItemId, terms)
      if (github.incomplete) incomplete = true
      first.push(...[...github.candidates].sort(compareScored).slice(0, KEY_GITHUB_ACTIVITY_LIMIT).map(({ candidate }) => candidate))
    }
  }

  const scored: WorkspaceAskScoredCandidate[] = []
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
    // GitHub items have no text index, so they are reached through the best-matched Work Items'
    // keys and kept only when they contain a term themselves.
    const workItems = scored
      .filter(({ candidate }) => candidate.source.type === 'work-item' &&
        (!keyWorkItem || candidateIdentity(candidate) !== candidateIdentity(keyWorkItem)))
      .sort(compareScored)
      .slice(0, TERM_GITHUB_WORK_ITEM_LIMIT)
    for (const { candidate } of workItems) {
      if (candidate.source.type !== 'work-item') continue
      const github = await ports.listWorkItemGitHubActivity(candidate.source.teamId, candidate.source.workItemId, searchedTerms)
      if (github.incomplete) incomplete = true
      scored.push(...github.candidates
        .filter(({ score }) => score > 0)
        .sort(compareScored)
        .slice(0, TERM_GITHUB_ACTIVITY_PER_WORK_ITEM))
    }
    scored.push(...await ports.searchSlack(searchedTerms, TERM_SLACK_MESSAGE_LIMIT))
  }

  const ordered = [
    ...first,
    ...scored.sort(compareScored).map(({ candidate }) => candidate),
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
