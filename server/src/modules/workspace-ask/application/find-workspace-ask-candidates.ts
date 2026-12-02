import {
  extractWorkspaceAskTerms,
  findWorkspaceAskWorkItemKey,
  WORKSPACE_ASK_MAX_CANDIDATES,
  WORKSPACE_ASK_SCHEMA_VERSION,
  WORKSPACE_ASK_TIMELINE_MAX_EVENTS,
  type WorkspaceAskCandidate,
  type WorkspaceAskCandidatesResponse,
  type WorkspaceAskTimeline,
  type WorkspaceAskTimelineEvent,
} from '@mukuroji/contracts'
import type {
  WorkspaceAskGitHubItem,
  WorkspaceAskPorts,
  WorkspaceAskScoredCandidate,
  WorkspaceAskSearchHit,
  WorkspaceAskWorkItemHistory,
} from './ports/workspace-ask-ports'

/** Search terms looked up in Workspace search, one search each; the longest terms are kept. */
const WORKSPACE_SEARCH_TERM_LIMIT = 4

/** Workspace search results read for each term. */
const WORKSPACE_SEARCH_RESULTS_PER_TERM = 10

/** Search hits read at the same time when turning hits into candidates. */
const SEARCH_HIT_READ_CONCURRENCY = 10

/** Slack messages that mention a named Work Item key, newest first, offered as candidates. */
const KEY_SLACK_MESSAGE_LIMIT = 5

/** Slack messages that mention a named Work Item key, newest first, placed on its timeline. */
const TIMELINE_SLACK_MESSAGE_LIMIT = 10

/** Slack messages matched by search terms. */
const TERM_SLACK_MESSAGE_LIMIT = 8

/** GitHub items that mention a named Work Item key, best matched and newest first. */
const KEY_GITHUB_ACTIVITY_LIMIT = 4

/** Best-matched Work Items whose GitHub items are compared with the question's terms. */
const TERM_GITHUB_WORK_ITEM_LIMIT = 3

/** GitHub items kept for each of those Work Items. */
const TERM_GITHUB_ACTIVITY_PER_WORK_ITEM = 3

/**
 * Scores GitHub items by the number of question terms their text contains, compared the same way
 * the terms were normalized (NFKC, lower case).
 *
 * @param items - Items the caller can read.
 * @param terms - Normalized question terms; none scores every item 0.
 * @returns The items with their scores, in the same order.
 */
function scoreGitHubItems(items: readonly WorkspaceAskGitHubItem[], terms: readonly string[]): WorkspaceAskScoredCandidate[] {
  return items.map(({ candidate, text }) => {
    const normalized = text.normalize('NFKC').toLocaleLowerCase()
    return { candidate, score: terms.filter((term) => normalized.includes(term)).length }
  })
}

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
 * Turns a candidate into a timeline event at its posting or update time.
 *
 * @param candidate - Slack message or GitHub item candidate.
 * @returns The event, or undefined for a candidate without a time.
 */
function toTimelineEvent(candidate: WorkspaceAskCandidate): WorkspaceAskTimelineEvent | undefined {
  const { source, occurredAt } = candidate
  if (!occurredAt || (source.type !== 'slack-message' && source.type !== 'github-activity')) return undefined
  return {
    at: occurredAt,
    kind: source.type,
    title: candidate.title,
    href: candidate.href,
    ...(candidate.externalUrl ? { externalUrl: candidate.externalUrl } : {}),
  }
}

/**
 * Builds a named Work Item's timeline from its history and the Slack messages and GitHub items that
 * mention its key, keeping the newest {@link WORKSPACE_ASK_TIMELINE_MAX_EVENTS} events, oldest first.
 *
 * @param history - Work Item history, time, and Agent Runs.
 * @param mentions - Slack and GitHub candidates that mention the key.
 * @param mentionsIncomplete - Whether the Slack messages or GitHub items were cut by their read limit.
 * @returns The timeline.
 */
function buildTimeline(
  history: WorkspaceAskWorkItemHistory,
  mentions: readonly WorkspaceAskCandidate[],
  mentionsIncomplete: boolean,
): WorkspaceAskTimeline {
  const events = [
    ...history.events,
    ...mentions.map(toTimelineEvent).filter((event) => event !== undefined),
  ].sort((left, right) => left.at.localeCompare(right.at) || left.kind.localeCompare(right.kind))
  const cut = events.length > WORKSPACE_ASK_TIMELINE_MAX_EVENTS
  return {
    events: events.slice(-WORKSPACE_ASK_TIMELINE_MAX_EVENTS),
    ...(history.effort ? { effort: history.effort } : {}),
    agentRuns: history.agentRuns,
    ...(cut || mentionsIncomplete || history.incomplete ? { incomplete: true as const } : {}),
  }
}

/**
 * Finds the sources a question may be answered from, limited to what the caller can read now
 * (ADR 0124, 0128). A Work Item key in the question brings that Work Item and the Slack messages
 * and GitHub items that mention it first; the question's terms then search Work Items, comments,
 * Documents, and Slack, and compare the GitHub items of the best-matched Work Items, ordered by the
 * number of terms each source matched and then by recency. GitHub items are reached only through
 * Work Item keys, as no index searches their text. A named key also brings the Work Item's timeline:
 * its creation and last update, the Slack messages and GitHub items that mention it, its Agent
 * Runs, the time recorded on it, and the AI cost the caller may see. No AI provider is called.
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
  let timeline: WorkspaceAskTimeline | undefined
  if (key) {
    const location = await ports.resolveWorkItemKey(key)
    const workItem = location ? await ports.readWorkItem(location.teamId, location.workItemId) : undefined
    if (location && workItem) {
      workItemKey = location.key
      keyWorkItem = workItem
      const slack = await ports.listKeySlackMessages(location.key, TIMELINE_SLACK_MESSAGE_LIMIT)
      first.push(workItem, ...slack.candidates.slice(0, KEY_SLACK_MESSAGE_LIMIT))
      const github = await ports.listWorkItemGitHubActivity(location.teamId, location.workItemId)
      if (github.incomplete) incomplete = true
      first.push(...scoreGitHubItems(github.candidates, terms).sort(compareScored).slice(0, KEY_GITHUB_ACTIVITY_LIMIT).map(({ candidate }) => candidate))
      const history = await ports.readWorkItemHistory(location.teamId, location.workItemId)
      if (history) {
        timeline = buildTimeline(
          history,
          [...slack.candidates, ...github.candidates.map(({ candidate }) => candidate)],
          slack.incomplete || github.incomplete,
        )
      }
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
      const github = await ports.listWorkItemGitHubActivity(candidate.source.teamId, candidate.source.workItemId)
      if (github.incomplete) incomplete = true
      scored.push(...scoreGitHubItems(github.candidates, searchedTerms)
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
    ...(timeline ? { timeline } : {}),
  }
}
