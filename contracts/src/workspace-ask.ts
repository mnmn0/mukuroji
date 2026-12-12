import { AI_ASK_MAX_QUESTION_LENGTH, type AiAskSource } from './ai-assistance'
import { parseWorkItemKey } from './work-items'

/** Current schema version of the question candidate response (ADR 0124). */
export const WORKSPACE_ASK_SCHEMA_VERSION = 1

/** Most candidates one candidate search returns. */
export const WORKSPACE_ASK_MAX_CANDIDATES = 12

/** Request of `POST /api/ask/candidates` and `POST /api/v1/ask/candidates`. */
export type WorkspaceAskCandidatesRequest = {
  /** Question in the caller's words, at most {@link AI_ASK_MAX_QUESTION_LENGTH} characters. */
  question: string
}

/**
 * Validates a candidate search request.
 *
 * @param value - Untrusted request body.
 * @returns The request with the question trimmed.
 * @throws TypeError When the question is missing, blank, or too long.
 */
export function parseWorkspaceAskCandidatesRequest(value: unknown): WorkspaceAskCandidatesRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('The request must be an object.')
  }
  const question = 'question' in value ? value.question : undefined
  if (typeof question !== 'string' || !question.trim()) throw new TypeError('A question is required.')
  if (question.length > AI_ASK_MAX_QUESTION_LENGTH) {
    throw new TypeError(`A question can be at most ${AI_ASK_MAX_QUESTION_LENGTH} characters.`)
  }
  return { question: question.trim() }
}

/** One permission-filtered source found for a question. */
export type WorkspaceAskCandidate = {
  /** Source reference that a question generation may cite. */
  source: AiAskSource
  /** Short label: a Work Item or Document title, a Slack channel and date, or a GitHub item. */
  title: string
  /** Bounded excerpt of the matching text. */
  excerpt?: string
  /** Application-relative location in Mukuroji. */
  href: string
  /** Original location outside Mukuroji, such as a Slack permalink or a GitHub link. */
  externalUrl?: string
  /** ISO 8601 time the source was posted or last updated, when known. */
  occurredAt?: string
}

/** Longest original source link a candidate or citation may carry. */
export const WORKSPACE_ASK_MAX_EXTERNAL_URL_LENGTH = 2_000

/**
 * Accepts only the original location of a known external source: an https Slack or GitHub link
 * with no user name, password, or port. Every producer and consumer of `externalUrl` applies it,
 * so a candidate or citation never points an agent or member anywhere else (ADR 0124, 0128).
 *
 * @param value - Link to check.
 * @returns Whether the link may be shown or followed as a source's original location.
 */
export function isWorkspaceAskExternalUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > WORKSPACE_ASK_MAX_EXTERNAL_URL_LENGTH) return false
  try {
    const url = new URL(value)
    const hostname = url.hostname.toLowerCase()
    return url.protocol === 'https:' && url.username === '' && url.password === '' && url.port === '' &&
      (hostname.endsWith('.slack.com') || hostname === 'github.com')
  } catch {
    return false
  }
}

/** Response of `GET /api/ask/candidates` and `GET /api/v1/ask/candidates`. */
export type WorkspaceAskCandidatesResponse = {
  /** Public schema version. */
  schemaVersion: typeof WORKSPACE_ASK_SCHEMA_VERSION
  /** Work Item key found in the question, when it named one the caller can read. */
  workItemKey?: string
  /** Search terms taken from the question. */
  terms: string[]
  /** Candidates, best match first; a named Work Item and its Slack mentions come first. */
  candidates: WorkspaceAskCandidate[]
  /**
   * Present when Workspace search stopped at its read or result limit before it looked at every Work Item,
   * comment, and Document, so a matching source may exist that is not listed. Fewer or more
   * specific terms narrow the search.
   */
  incomplete?: true
  /** What happened around the named Work Item, present with {@link WorkspaceAskCandidatesResponse.workItemKey}. */
  timeline?: WorkspaceAskTimeline
}

/** Most events one Work Item timeline returns; the newest are kept. */
export const WORKSPACE_ASK_TIMELINE_MAX_EVENTS = 30

/** Kinds of events in a Work Item timeline. */
export const WORKSPACE_ASK_TIMELINE_EVENT_KINDS = [
  'work-item-created',
  'work-item-updated',
  'github-activity',
  'slack-message',
  'agent-run',
] as const

/** Kind of one Work Item timeline event. */
export type WorkspaceAskTimelineEventKind = (typeof WORKSPACE_ASK_TIMELINE_EVENT_KINDS)[number]

/** One dated event around a Work Item (ADR 0128). */
export type WorkspaceAskTimelineEvent = {
  /** ISO 8601 time of the event. */
  at: string
  /** What happened. */
  kind: WorkspaceAskTimelineEventKind
  /** Short label: the Work Item, a GitHub item, a Slack channel, or an agent. */
  title: string
  /** Application-relative location in Mukuroji. */
  href: string
  /** Original location outside Mukuroji: a Slack permalink or a GitHub link. */
  externalUrl?: string
}

/** Time recorded on a Work Item by every member, in the Projects the caller can read. */
export type WorkspaceAskTimelineEffort = {
  /** Minutes recorded. */
  recordedMinutes: number
  /** Time entries counted. */
  entryCount: number
  /** Start of the period read: the Work Item's creation, or the read limit when it is older. */
  since: string
}

/** Agent Runs of a Work Item and the AI cost the caller may see. */
export type WorkspaceAskTimelineAgentRuns = {
  /** Runs counted, newest first up to the read limit. */
  count: number
  /**
   * Estimated AI cost in US dollars of the counted runs whose cost the caller may see (ADR 0111);
   * absent when the caller may see none.
   */
  estimatedCostUsd?: number
  /** Present when the cost leaves out runs the caller may not see or usage still arriving. */
  costPartial?: true
}

/** Work Item timeline returned with candidates when the question names a key (ADR 0128). */
export type WorkspaceAskTimeline = {
  /** Events oldest first, at most {@link WORKSPACE_ASK_TIMELINE_MAX_EVENTS}. */
  events: WorkspaceAskTimelineEvent[]
  /** Recorded time; absent when the caller cannot read the Team's time records. */
  effort?: WorkspaceAskTimelineEffort
  /** Agent Runs and their AI cost. */
  agentRuns: WorkspaceAskTimelineAgentRuns
  /** Present when a read limit cut events, time entries, or runs, so totals are a lower bound. */
  incomplete?: true
}

/** Shortest search term kept from a question, in characters. */
const MIN_TERM_LENGTH = 2

/** Most search terms kept from a question. */
export const WORKSPACE_ASK_MAX_TERMS = 6

/**
 * Longest search term in characters. Longer runs are cut, which keeps every term well inside the
 * Workspace search keyword limit while still matching as a substring.
 */
export const WORKSPACE_ASK_MAX_TERM_LENGTH = 64

/** Key-shaped words in a question, in either case, not inside a longer word. */
const QUESTION_KEY_PATTERN = /(?<![A-Za-z0-9_-])[A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]{0,8}(?![A-Za-z0-9_])/gu

/**
 * Finds the first Work Item key written in a question. Unlike Slack messages, a question may
 * spell the key in lower case, since the caller typed it to look the Work Item up.
 *
 * @param question - Question in the operator's words.
 * @returns The canonical key, or undefined when the question names none.
 */
export function findWorkspaceAskWorkItemKey(question: string): string | undefined {
  for (const match of question.normalize('NFKC').matchAll(QUESTION_KEY_PATTERN)) {
    const key = parseWorkItemKey(match[0])?.key
    if (key) return key
  }
  return undefined
}

/** Options of {@link extractWorkspaceAskTerms}. */
export type WorkspaceAskTermOptions = {
  /** Keeps words shaped like Work Item keys (such as `ISO-27001`), for a search with no key lookup. */
  keepKeyShapedWords?: boolean
}

/**
 * Takes search terms from a natural-language question without a tokenizer: words split on
 * spaces and punctuation, and Japanese split at hiragana, which mostly marks particles and
 * endings. Work Item keys are left out, since the key lookup finds them, unless the caller has
 * no key lookup and keeps them. Longer terms come first, since they narrow the search most.
 *
 * @param question - Question in the operator's words.
 * @param options - Extraction options.
 * @returns Distinct lower-case terms, at most {@link WORKSPACE_ASK_MAX_TERMS}.
 */
export function extractWorkspaceAskTerms(question: string, options: WorkspaceAskTermOptions = {}): string[] {
  const normalized = question.normalize('NFKC')
  const pieces = (options.keepKeyShapedWords ? normalized : normalized.replace(QUESTION_KEY_PATTERN, ' '))
    .toLocaleLowerCase()
    .split(/[\s\p{P}\p{S}\p{Script=Hiragana}]+/u)
    .map((piece) => [...piece.trim()].slice(0, WORKSPACE_ASK_MAX_TERM_LENGTH).join(''))
    .filter((piece) => [...piece].length >= MIN_TERM_LENGTH)
  const distinct = [...new Set(pieces)]
  return distinct
    .map((term, index) => ({ term, index }))
    .sort((left, right) => [...right.term].length - [...left.term].length || left.index - right.index)
    .slice(0, WORKSPACE_ASK_MAX_TERMS)
    .map(({ term }) => term)
}
