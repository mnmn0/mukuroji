/** Days back the decision candidates of a Project are looked for (ADR 0133). */
export const PROJECT_DECISION_CANDIDATE_WINDOW_DAYS = 30

/** Most decision candidates one read returns. */
export const PROJECT_DECISION_CANDIDATES_MAX = 20

/** Longest candidate text a response carries, the same as a decision's content. */
export const PROJECT_DECISION_CANDIDATE_TEXT_MAX_LENGTH = 2_000

/** Longest candidate ID. */
export const PROJECT_DECISION_CANDIDATE_ID_MAX_LENGTH = 64

/** Where a decision candidate was found. */
export type ProjectDecisionCandidateKind = 'slack-message' | 'github-document'

/**
 * A message or document that looks like a decision and is not yet in the Project's decision log.
 * A person checks it and records it, or dismisses it.
 */
export type ProjectDecisionCandidate = {
  /** Stable ID derived from the source, used to dismiss the candidate. */
  id: string
  /** Where the candidate was found. */
  kind: ProjectDecisionCandidateKind
  /** Suggested decision summary: the message's first line, or the document's title. */
  title: string
  /** Message text or the start of the document, cut to the decision content limit. */
  text: string
  /** Link to the message or the document. */
  url: string
  /** Slack display name or GitHub login of the author, when known. */
  authorName?: string
  /** Slack channel name or `owner/repo`. */
  place?: string
  /** When the message was posted or the document last changed. */
  occurredAt: string
}

/** Response of `GET /api/teams/:teamId/projects/:projectId/decision-candidates`. */
export type ProjectDecisionCandidatesResponse = {
  /** Team that owns the Project. */
  teamId: string
  /** Project. */
  projectId: string
  /** Candidates, newest first. */
  candidates: ProjectDecisionCandidate[]
  /** Whether more candidates were found than returned. */
  truncated: boolean
  /** Whether the viewer may dismiss candidates and record decisions. */
  canEdit: boolean
}

/**
 * Checks for a plain object.
 *
 * @param value - Value to check.
 * @returns Whether the value is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Checks whether a value is a candidate kind.
 *
 * @param value - Value to check.
 * @returns Whether the value names a known kind.
 */
export function isProjectDecisionCandidateKind(value: unknown): value is ProjectDecisionCandidateKind {
  return value === 'slack-message' || value === 'github-document'
}

/**
 * Checks whether a value can be a candidate ID: letters, digits, `-`, and `_`.
 *
 * @param value - Value to check.
 * @returns Whether the value is a well-formed ID.
 */
export function isProjectDecisionCandidateId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= PROJECT_DECISION_CANDIDATE_ID_MAX_LENGTH
    && /^[A-Za-z0-9_-]+$/u.test(value)
}

/**
 * Validates one candidate.
 *
 * @param value - Untrusted value.
 * @returns The candidate, or `undefined` when any part is malformed.
 */
function parseCandidate(value: unknown): ProjectDecisionCandidate | undefined {
  if (!isRecord(value) || !isProjectDecisionCandidateId(value.id) || !isProjectDecisionCandidateKind(value.kind)) return undefined
  if (typeof value.title !== 'string' || typeof value.text !== 'string' || typeof value.url !== 'string') return undefined
  if (typeof value.occurredAt !== 'string' || Number.isNaN(Date.parse(value.occurredAt))) return undefined
  if (value.authorName !== undefined && typeof value.authorName !== 'string') return undefined
  if (value.place !== undefined && typeof value.place !== 'string') return undefined
  return {
    id: value.id,
    kind: value.kind,
    title: value.title,
    text: value.text,
    url: value.url,
    ...(typeof value.authorName === 'string' ? { authorName: value.authorName } : {}),
    ...(typeof value.place === 'string' ? { place: value.place } : {}),
    occurredAt: value.occurredAt,
  }
}

/**
 * Validates a decision candidates response.
 *
 * @param value - Untrusted response body.
 * @returns The response, or `undefined` when any part is malformed.
 */
export function parseProjectDecisionCandidatesResponse(value: unknown): ProjectDecisionCandidatesResponse | undefined {
  if (!isRecord(value) || typeof value.teamId !== 'string' || typeof value.projectId !== 'string') return undefined
  if (!Array.isArray(value.candidates) || typeof value.truncated !== 'boolean' || typeof value.canEdit !== 'boolean') return undefined
  const candidates: ProjectDecisionCandidate[] = []
  for (const item of value.candidates) {
    const candidate = parseCandidate(item)
    if (!candidate) return undefined
    candidates.push(candidate)
  }
  return { teamId: value.teamId, projectId: value.projectId, candidates, truncated: value.truncated, canEdit: value.canEdit }
}
