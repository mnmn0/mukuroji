import { createHash } from 'node:crypto'
import {
  compareTimestampsNewestFirst,
  isProjectDecisionCandidateId,
  normalizeProjectDecisionSourceUrl,
  PROJECT_DECISION_CANDIDATE_TEXT_MAX_LENGTH,
  PROJECT_DECISION_CANDIDATE_WINDOW_DAYS,
  PROJECT_DECISION_CANDIDATES_MAX,
  PROJECT_DECISION_TITLE_MAX_LENGTH,
  type ProjectDecisionCandidate,
  type ProjectDecisionCandidatesResponse,
} from '@mukuroji/contracts'
import { ProjectDataError } from '../../directory'
import type { ProjectDecisionLogScope } from './project-decision-log-use-cases'

/** Most dismissals one Project keeps; the oldest are dropped first. */
export const PROJECT_DECISION_CANDIDATE_DISMISSALS_MAX = 500

/**
 * Words that mark a message as a decision. Compared after NFKC and lower-casing, so full-width
 * and capitalized forms match too.
 */
const DECISION_PHRASES = [
  '決定',
  '決まり',
  '決まった',
  '決めた',
  '決めました',
  '決めます',
  '合意',
  '確定',
  '方針',
  'decided',
  'decision',
  'agreed',
  "let's go with",
  'we will go with',
  "we'll go with",
]

/** Final characters of a question, which asks for a decision rather than states one. */
const QUESTION_ENDINGS = ['?', '？']

/** Directory names that hold architecture decision records. */
const DECISION_DOCUMENT_DIRECTORIES = new Set(['adr', 'adrs', 'decisions', 'decision-records'])

/** One dismissal to store. */
export type ProjectDecisionCandidateDismissal<CallerAuthorization> = {
  /** Dismissed candidate. */
  candidateId: string
  /** ISO time of the dismissal. */
  now: string
  /** ISO time before which dismissals are dropped. */
  keepAfter: string
  /** Fences that fail the write when the caller lost access to the Project before it commits. */
  callerAuthorization: readonly CallerAuthorization[]
}

/** Persistence of the candidates a Project dismissed. */
export type ProjectDecisionCandidateDismissalStore<CallerAuthorization = unknown> = {
  /**
   * Reads the dismissed candidate IDs of a Project that are still in force.
   *
   * @param scope - Team and Project.
   * @param keepAfter - ISO time before which a dismissal has lapsed.
   * @returns Dismissed IDs dismissed at or after `keepAfter`.
   */
  listDismissedCandidateIds(scope: ProjectDecisionLogScope, keepAfter: string): Promise<Set<string>>
  /**
   * Adds one dismissal together with the caller's fences, dropping dismissals older than the
   * candidate window.
   *
   * @param scope - Team and Project.
   * @param dismissal - Candidate, times, and fences.
   */
  dismissCandidate(scope: ProjectDecisionLogScope, dismissal: ProjectDecisionCandidateDismissal<CallerAuthorization>): Promise<void>
}

/** A Slack message read from a channel mapped to the Project. */
export type DecisionCandidateSlackMessage = {
  /** Channel ID. */
  channelId: string
  /** Channel name, when known. */
  channelName?: string
  /** Message timestamp. */
  ts: string
  /** Text. */
  text: string
  /** Author display name, when known. */
  authorName?: string
  /** Link to the message. */
  permalink: string
  /** ISO time the message was posted. */
  postedAt: string
}

/** A document read from a repository linked to the Project. */
export type DecisionCandidateGitHubDocument = {
  /** Repository ID. */
  repositoryId: string
  /** `owner/repo`. */
  repository: string
  /** Path hash, the stored item ID. */
  itemId: string
  /** File path. */
  path: string
  /** Title: the first heading or the file name. */
  title: string
  /** Link to the file. */
  url: string
  /** Author login, when known. */
  authorLogin?: string
  /** ISO time the file last changed. */
  updatedAt: string
}

/** Sources read for one candidate request, already limited to what the caller may read. */
export type ProjectDecisionCandidateSources = {
  /** Messages of the Project's Slack channels within the window. */
  slackMessages: readonly DecisionCandidateSlackMessage[]
  /** Documents of the Project's GitHub repositories. */
  githubDocuments: readonly DecisionCandidateGitHubDocument[]
  /** Source URLs of the decisions already in the log. */
  recordedSourceUrls: ReadonlySet<string>
}

/**
 * Normalizes text for phrase comparison.
 *
 * @param value - Text.
 * @returns NFKC, lower-cased text.
 */
function normalize(value: string) {
  return value.normalize('NFKC').toLocaleLowerCase()
}

/**
 * Tells whether a message states a decision: it contains a decision phrase and does not end as a
 * question.
 *
 * @param text - Message text.
 * @returns Whether the message looks like a decision.
 */
export function looksLikeDecisionMessage(text: string): boolean {
  const normalized = normalize(text).trim()
  if (normalized.length === 0) return false
  if (QUESTION_ENDINGS.some((ending) => normalized.endsWith(ending))) return false
  return DECISION_PHRASES.some((phrase) => normalized.includes(phrase))
}

/**
 * Tells whether a repository file is a decision record: a Markdown file under a directory named
 * like `adr` or `decisions`.
 *
 * @param path - File path in the repository.
 * @returns Whether the file is a decision record.
 */
export function isDecisionDocumentPath(path: string): boolean {
  const parts = path.toLowerCase().split('/')
  const fileName = parts.at(-1) ?? ''
  if (!/\.(md|mdx|markdown)$/u.test(fileName) || fileName.startsWith('readme.')) return false
  return parts.slice(0, -1).some((part) => DECISION_DOCUMENT_DIRECTORIES.has(part))
}

/**
 * Tells whether a candidate link points where its kind says and can be a decision source: an
 * `https` link to a Slack workspace for a message, or to github.com for a document.
 *
 * @param candidate - Candidate.
 * @returns Whether the link is safe to show and record.
 */
function hasTrustedLink(candidate: ProjectDecisionCandidate): boolean {
  if (normalizeProjectDecisionSourceUrl(candidate.url) === undefined) return false
  const url = new URL(candidate.url)
  if (url.protocol !== 'https:') return false
  return candidate.kind === 'slack-message'
    ? url.hostname.endsWith('.slack.com')
    : url.hostname === 'github.com'
}

/**
 * Derives a candidate ID from its source, so the same message or file keeps its ID across reads.
 *
 * @param sourceKey - Source identity such as `slack:<channel>:<ts>`.
 * @returns A 32-character URL-safe ID.
 */
export function createProjectDecisionCandidateId(sourceKey: string): string {
  return createHash('sha256').update(sourceKey).digest('base64url').slice(0, 32)
}

/**
 * Cuts text to a length in UTF-16 code units, the unit the decision contract counts, without
 * splitting a surrogate pair.
 *
 * @param text - Text.
 * @param maxLength - Most UTF-16 code units.
 * @returns The text, cut with an ellipsis when longer.
 */
export function cutProjectDecisionCandidateText(text: string, maxLength: number) {
  if (text.length <= maxLength) return text
  let end = maxLength - 1
  const last = text.charCodeAt(end - 1)
  // A high surrogate at the cut would leave half a character.
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return `${text.slice(0, end)}…`
}

/**
 * Builds a candidate from a Slack message.
 *
 * @param message - Message.
 * @returns The candidate.
 */
function fromSlackMessage(message: DecisionCandidateSlackMessage): ProjectDecisionCandidate {
  const text = message.text.trim()
  const firstLine = text.split('\n').find((line) => line.trim().length > 0)?.trim() ?? text
  return {
    id: createProjectDecisionCandidateId(`slack:${message.channelId}:${message.ts}`),
    kind: 'slack-message',
    title: cutProjectDecisionCandidateText(firstLine, PROJECT_DECISION_TITLE_MAX_LENGTH),
    text: cutProjectDecisionCandidateText(text, PROJECT_DECISION_CANDIDATE_TEXT_MAX_LENGTH),
    url: message.permalink,
    ...(message.authorName ? { authorName: message.authorName } : {}),
    ...(message.channelName ? { place: `#${message.channelName}` } : {}),
    occurredAt: message.postedAt,
  }
}

/**
 * Builds a candidate from a decision record in a repository.
 *
 * @param document - Document.
 * @returns The candidate.
 */
function fromGitHubDocument(document: DecisionCandidateGitHubDocument): ProjectDecisionCandidate {
  return {
    id: createProjectDecisionCandidateId(`github:${document.repositoryId}:document:${document.itemId}`),
    kind: 'github-document',
    title: cutProjectDecisionCandidateText(document.title.trim() || document.path, PROJECT_DECISION_TITLE_MAX_LENGTH),
    text: cutProjectDecisionCandidateText(document.path, PROJECT_DECISION_CANDIDATE_TEXT_MAX_LENGTH),
    url: document.url,
    ...(document.authorLogin ? { authorName: document.authorLogin } : {}),
    place: document.repository,
    occurredAt: document.updatedAt,
  }
}

/**
 * Returns the start of the candidate window.
 *
 * @param now - Current time.
 * @returns The ISO time the window starts at.
 */
export function projectDecisionCandidateWindowStart(now: Date): string {
  return new Date(now.getTime() - PROJECT_DECISION_CANDIDATE_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString()
}

/**
 * Chooses the decision candidates of a Project (ADR 0133): Slack messages in its channels that state
 * a decision, and decision records in its repositories, that changed within the window and are not
 * yet a source of a decision in the log nor dismissed.
 *
 * @param store - Dismissal persistence.
 * @param scope - Authorized Team and Project.
 * @param sources - Messages and documents the caller may read, and the log's source URLs.
 * @param options - Current time and whether the caller may edit the log.
 * @param options.now - Current time.
 * @param options.canEdit - Whether the caller may record and dismiss.
 * @returns The candidates response.
 */
export async function readProjectDecisionCandidatesUseCase(
  store: ProjectDecisionCandidateDismissalStore,
  scope: ProjectDecisionLogScope,
  sources: ProjectDecisionCandidateSources,
  options: { now: Date, canEdit: boolean },
): Promise<ProjectDecisionCandidatesResponse> {
  const windowStart = projectDecisionCandidateWindowStart(options.now)
  const dismissed = await store.listDismissedCandidateIds(scope, windowStart)
  const recorded = new Set([...sources.recordedSourceUrls].map((url) => normalizeProjectDecisionSourceUrl(url) ?? url))
  const candidates = [
    ...sources.slackMessages.filter((message) => looksLikeDecisionMessage(message.text)).map(fromSlackMessage),
    ...sources.githubDocuments.filter((document) => isDecisionDocumentPath(document.path)).map(fromGitHubDocument),
  ]
    .filter((candidate) => candidate.occurredAt >= windowStart && hasTrustedLink(candidate))
    .filter((candidate) => !dismissed.has(candidate.id))
    .filter((candidate) => !recorded.has(normalizeProjectDecisionSourceUrl(candidate.url) ?? candidate.url))
    .sort((left, right) => compareTimestampsNewestFirst(left.occurredAt, right.occurredAt) || left.id.localeCompare(right.id))
  return {
    teamId: scope.teamId,
    projectId: scope.projectId,
    candidates: candidates.slice(0, PROJECT_DECISION_CANDIDATES_MAX),
    truncated: candidates.length > PROJECT_DECISION_CANDIDATES_MAX,
    canEdit: options.canEdit,
  }
}

/**
 * Dismisses one candidate so the Project's candidate list no longer shows it.
 *
 * @param store - Dismissal persistence.
 * @param scope - Authorized Team and Project.
 * @param candidateId - Candidate ID from the route.
 * @param now - Current time.
 * @param callerAuthorization - Fences committed with the dismissal.
 * @throws ProjectDataError 400 for a malformed ID.
 */
export async function dismissProjectDecisionCandidateUseCase<CallerAuthorization>(
  store: ProjectDecisionCandidateDismissalStore<CallerAuthorization>,
  scope: ProjectDecisionLogScope,
  candidateId: string,
  now: Date,
  callerAuthorization: readonly CallerAuthorization[],
): Promise<void> {
  if (!isProjectDecisionCandidateId(candidateId)) {
    throw new ProjectDataError(400, 'ProjectDecisionCandidateInvalid', 'Candidate ID is malformed.')
  }
  await store.dismissCandidate(scope, {
    candidateId,
    now: now.toISOString(),
    keepAfter: projectDecisionCandidateWindowStart(now),
    callerAuthorization,
  })
}
