import {
  GITHUB_ACTIVITY_ITEM_ID_PATTERN,
  GITHUB_ACTIVITY_ITEM_TYPES,
  GITHUB_REPOSITORY_ID_PATTERN,
  WORKSPACE_ASK_MAX_CANDIDATES,
  WORKSPACE_ASK_SCHEMA_VERSION,
  WORKSPACE_ASK_TIMELINE_EVENT_KINDS,
  WORKSPACE_ASK_TIMELINE_MAX_EVENTS,
  type AiAskSource,
  type GitHubActivityItemType,
  type WorkspaceAskCandidate,
  type WorkspaceAskCandidatesResponse,
  type WorkspaceAskTimeline,
  type WorkspaceAskTimelineEffort,
  type WorkspaceAskTimelineEvent,
  type WorkspaceAskTimelineEventKind,
} from '@mukuroji/contracts'
import { resolveApiBaseUrl } from '../../../shared/api/apiBaseUrl'
import { isRecord } from '../../../shared/api/jsonValidation'
import { isSafeApplicationPath } from '../../../shared/routing/applicationPath'
import { isExternalSourceUrl } from '../model/aiGenerationValidation'

/** Base URL of the Workspace API. */
const askApiBaseUrl = resolveApiBaseUrl('workspaceWithoutProjects')

/** Error of a question candidate request with its HTTP status. */
export class WorkspaceAskApiError extends Error {
  /** HTTP status of the response, or 0 when the request did not reach the server. */
  readonly status: number

  /**
   * Creates the error.
   *
   * @param status - HTTP status.
   * @param message - Safe message.
   */
  constructor(status: number, message: string) {
    super(message)
    this.name = 'WorkspaceAskApiError'
    this.status = status
  }
}

/**
 * Finds the sources the signed-in member can read that may answer a question (ADR 0124). No AI
 * provider is called by this request.
 *
 * @param accessToken - Access token of the member.
 * @param question - Question in the member's words.
 * @param signal - Aborts the request when the member asks something else.
 * @returns Candidates, best first.
 */
export async function findWorkspaceAskCandidates(
  accessToken: string,
  question: string,
  signal?: AbortSignal,
): Promise<WorkspaceAskCandidatesResponse> {
  let response: Response
  try {
    response = await fetch(`${askApiBaseUrl}/ask/candidates`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question }),
      ...(signal ? { signal } : {}),
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new WorkspaceAskApiError(0, 'The question request failed.')
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new WorkspaceAskApiError(response.status, 'The question response was malformed.')
  }
  if (!response.ok) throw new WorkspaceAskApiError(response.status, 'The question request failed.')
  return parseWorkspaceAskCandidatesResponse(body)
}

/**
 * Validates a candidate response, keeping only links that stay inside Mukuroji or go to a known
 * source host.
 *
 * @param value - Raw response body.
 * @returns The response.
 * @throws WorkspaceAskApiError When the body has another shape.
 */
export function parseWorkspaceAskCandidatesResponse(value: unknown): WorkspaceAskCandidatesResponse {
  if (
    !isRecord(value) ||
    value.schemaVersion !== WORKSPACE_ASK_SCHEMA_VERSION ||
    !Array.isArray(value.terms) ||
    !value.terms.every((term) => typeof term === 'string') ||
    !Array.isArray(value.candidates) ||
    value.candidates.length > WORKSPACE_ASK_MAX_CANDIDATES ||
    (value.workItemKey !== undefined && typeof value.workItemKey !== 'string') ||
    (value.incomplete !== undefined && value.incomplete !== true)
  ) {
    throw new WorkspaceAskApiError(200, 'The question response was malformed.')
  }
  const terms: string[] = value.terms.filter((term): term is string => typeof term === 'string')
  return {
    schemaVersion: WORKSPACE_ASK_SCHEMA_VERSION,
    ...(typeof value.workItemKey === 'string' ? { workItemKey: value.workItemKey } : {}),
    terms,
    candidates: value.candidates.map(parseCandidate),
    ...(value.incomplete === true ? { incomplete: true as const } : {}),
    ...(value.timeline === undefined ? {} : { timeline: parseTimeline(value.timeline) }),
  }
}

/**
 * Validates a Work Item timeline.
 *
 * @param value - Raw timeline.
 * @returns The timeline.
 */
function parseTimeline(value: unknown): WorkspaceAskTimeline {
  if (
    !isRecord(value) ||
    !Array.isArray(value.events) ||
    value.events.length > WORKSPACE_ASK_TIMELINE_MAX_EVENTS ||
    !isRecord(value.agentRuns) ||
    !isCount(value.agentRuns.count) ||
    (value.agentRuns.estimatedCostUsd !== undefined && !isAmount(value.agentRuns.estimatedCostUsd)) ||
    (value.agentRuns.costPartial !== undefined && value.agentRuns.costPartial !== true) ||
    (value.incomplete !== undefined && value.incomplete !== true)
  ) {
    throw new WorkspaceAskApiError(200, 'The question response was malformed.')
  }
  const { agentRuns } = value
  const count = agentRuns.count
  if (!isCount(count)) throw new WorkspaceAskApiError(200, 'The question response was malformed.')
  return {
    events: value.events.map(parseTimelineEvent),
    ...(value.effort === undefined ? {} : { effort: parseEffort(value.effort) }),
    agentRuns: {
      count,
      ...(isAmount(agentRuns.estimatedCostUsd) ? { estimatedCostUsd: agentRuns.estimatedCostUsd } : {}),
      ...(agentRuns.costPartial === true ? { costPartial: true as const } : {}),
    },
    ...(value.incomplete === true ? { incomplete: true as const } : {}),
  }
}

/**
 * Validates one timeline event, keeping only links inside Mukuroji or to a known source host.
 *
 * @param value - Raw event.
 * @returns The event.
 */
function parseTimelineEvent(value: unknown): WorkspaceAskTimelineEvent {
  if (
    !isRecord(value) ||
    !isTimestamp(value.at) ||
    !isTimelineEventKind(value.kind) ||
    typeof value.title !== 'string' ||
    typeof value.href !== 'string' ||
    !isSafeApplicationPath(value.href) ||
    (value.externalUrl !== undefined && !isExternalSourceUrl(value.externalUrl))
  ) {
    throw new WorkspaceAskApiError(200, 'The question response was malformed.')
  }
  return {
    at: value.at,
    kind: value.kind,
    title: value.title,
    href: value.href,
    ...(typeof value.externalUrl === 'string' ? { externalUrl: value.externalUrl } : {}),
  }
}

/**
 * Validates recorded time.
 *
 * @param value - Raw effort.
 * @returns The effort.
 */
function parseEffort(value: unknown): WorkspaceAskTimelineEffort {
  if (!isRecord(value) || !isCount(value.recordedMinutes) || !isCount(value.entryCount) || !isTimestamp(value.since)) {
    throw new WorkspaceAskApiError(200, 'The question response was malformed.')
  }
  return { recordedMinutes: value.recordedMinutes, entryCount: value.entryCount, since: value.since }
}

/**
 * Reports whether a value is a timeline event kind.
 *
 * @param value - Unknown value.
 * @returns Whether it is a kind.
 */
function isTimelineEventKind(value: unknown): value is WorkspaceAskTimelineEventKind {
  return WORKSPACE_ASK_TIMELINE_EVENT_KINDS.some((kind) => kind === value)
}

/**
 * Reports whether a value is a time the screen can format.
 *
 * @param value - Unknown value.
 * @returns Whether it is a parseable timestamp.
 */
function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

/**
 * Reports whether a value is a non-negative integer count.
 *
 * @param value - Unknown value.
 * @returns Whether it is a count.
 */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Reports whether a value is a finite non-negative amount.
 *
 * @param value - Unknown value.
 * @returns Whether it is an amount.
 */
function isAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * Validates one candidate.
 *
 * @param value - Raw candidate.
 * @returns The candidate.
 */
function parseCandidate(value: unknown): WorkspaceAskCandidate {
  if (
    !isRecord(value) ||
    typeof value.title !== 'string' ||
    typeof value.href !== 'string' ||
    !isSafeApplicationPath(value.href) ||
    (value.excerpt !== undefined && typeof value.excerpt !== 'string') ||
    (value.occurredAt !== undefined && typeof value.occurredAt !== 'string') ||
    (value.externalUrl !== undefined && !isExternalSourceUrl(value.externalUrl))
  ) {
    throw new WorkspaceAskApiError(200, 'The question response was malformed.')
  }
  return {
    source: parseSource(value.source),
    title: value.title,
    href: value.href,
    ...(typeof value.excerpt === 'string' ? { excerpt: value.excerpt } : {}),
    ...(typeof value.externalUrl === 'string' ? { externalUrl: value.externalUrl } : {}),
    ...(typeof value.occurredAt === 'string' ? { occurredAt: value.occurredAt } : {}),
  }
}

/**
 * Validates one source reference.
 *
 * @param value - Raw source.
 * @returns The source.
 */
function parseSource(value: unknown): AiAskSource {
  if (!isRecord(value) || !isRevision(value.expectedRevision)) {
    throw new WorkspaceAskApiError(200, 'The question response was malformed.')
  }
  const expectedRevision = value.expectedRevision
  if (value.type === 'work-item' && typeof value.teamId === 'string' && typeof value.workItemId === 'string') {
    return { type: 'work-item', teamId: value.teamId, workItemId: value.workItemId, expectedRevision }
  }
  if (
    value.type === 'work-item-comment' && typeof value.teamId === 'string' &&
    typeof value.workItemId === 'string' && typeof value.commentId === 'string'
  ) {
    return {
      type: 'work-item-comment',
      teamId: value.teamId,
      workItemId: value.workItemId,
      commentId: value.commentId,
      expectedRevision,
    }
  }
  if (value.type === 'document' && typeof value.documentId === 'string') {
    return { type: 'document', documentId: value.documentId, expectedRevision }
  }
  if (value.type === 'slack-message' && typeof value.channelId === 'string' && typeof value.ts === 'string') {
    return { type: 'slack-message', channelId: value.channelId, ts: value.ts, expectedRevision }
  }
  if (
    value.type === 'github-activity' && typeof value.repositoryId === 'string' &&
    GITHUB_REPOSITORY_ID_PATTERN.test(value.repositoryId) && isGitHubActivityItemType(value.itemType) &&
    typeof value.itemId === 'string' && GITHUB_ACTIVITY_ITEM_ID_PATTERN.test(value.itemId)
  ) {
    return {
      type: 'github-activity',
      repositoryId: value.repositoryId,
      itemType: value.itemType,
      itemId: value.itemId,
      expectedRevision,
    }
  }
  throw new WorkspaceAskApiError(200, 'The question response was malformed.')
}

/**
 * Reports whether a value is a stored GitHub item type.
 *
 * @param value - Unknown value.
 * @returns Whether it is an item type.
 */
function isGitHubActivityItemType(value: unknown): value is GitHubActivityItemType {
  return GITHUB_ACTIVITY_ITEM_TYPES.some((type) => type === value)
}

/**
 * Reports whether a value is a non-negative integer revision.
 *
 * @param value - Unknown value.
 * @returns Whether it is a revision.
 */
function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
