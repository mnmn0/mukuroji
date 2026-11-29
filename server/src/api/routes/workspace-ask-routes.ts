import {
  extractWorkspaceAskTerms,
  findWorkspaceAskWorkItemKey,
  parseWorkspaceAskCandidatesRequest,
  WORKSPACE_ASK_MAX_CANDIDATES,
  WORKSPACE_ASK_SCHEMA_VERSION,
  type SlackChannelTarget,
  type SlackMessageView,
  type WorkspaceAskCandidate,
  type WorkspaceAskCandidatesRequest,
  type WorkspaceAskCandidatesResponse,
  type WorkspaceSearchResult,
} from '@mukuroji/contracts'
import type { Hono } from 'hono'
import { createWorkItemCollaborationEntityKey } from '../../modules/collaboration/collaboration'
import { ProjectDataError } from '../../modules/directory'
import { DocumentError } from '../../modules/documents'
import {
  listWorkItemSlackMessages,
  searchSlackMessages,
  type SlackMessageReadPorts,
} from '../../modules/slack-ingest'
import { isTeamIssueNotFoundError } from '../../modules/work-items'
import { developerPlatformDependencies, workItemDependencies } from '../shared/app-dependencies'
import type { PublicAskService } from '../../modules/developer-platform/public-api'
import { resolveDeveloperCredentialPrincipal } from '../shared/developer-platform-access'
import { readBearerAccessToken, readJson } from '../shared/http'
import { requireWorkspaceBusinessRead, type WorkspacePrincipal } from '../shared/project-access'
import { authenticateWorkspacePrincipal } from '../shared/request-authorization'
import { resolveReadableWorkItemKey } from '../shared/project-directory-visibility'
import {
  createWorkspaceSearchContext,
  parseSearchWorkItemEntityIdForTeam,
  toWorkspaceSearchErrorResponse,
} from '../shared/search-access'
import { canReadSlackChannelTarget } from '../shared/slack-channel-target-access'
import { loadAuthorizedTeamIssue } from '../shared/work-item-access'
import { searchWorkspaceForPrincipal } from './search-routes'

/** Search terms looked up in Workspace search, one search each; the longest terms are kept. */
const WORKSPACE_SEARCH_TERM_LIMIT = 4

/** Workspace search results read for each term. */
const WORKSPACE_SEARCH_RESULTS_PER_TERM = 10

/** Slack messages that mention a named Work Item key, newest first. */
const KEY_SLACK_MESSAGE_LIMIT = 5

/** Slack messages matched by search terms. */
const TERM_SLACK_MESSAGE_LIMIT = 8

/** Longest excerpt returned with a candidate, in characters. */
const EXCERPT_LIMIT = 500

/** Entity types of Workspace search that a question may cite. */
const ASKABLE_ENTITY_TYPES = ['work-item', 'comment', 'document'] as const

/** One candidate with the evidence used to order it. */
type ScoredCandidate = {
  /** The candidate. */
  candidate: WorkspaceAskCandidate
  /** Search terms the source matched. */
  score: number
}

/**
 * Cuts text to the excerpt length.
 *
 * @param value - Text.
 * @returns Excerpt, or undefined for blank text.
 */
function toExcerpt(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed) return undefined
  return trimmed.length > EXCERPT_LIMIT ? `${trimmed.slice(0, EXCERPT_LIMIT)}…` : trimmed
}

/**
 * Builds the identity used to drop a source found twice.
 *
 * @param candidate - Candidate.
 * @returns Identity string.
 */
function candidateIdentity(candidate: WorkspaceAskCandidate): string {
  const { source } = candidate
  if (source.type === 'work-item') return `work-item:${source.teamId}:${source.workItemId}`
  if (source.type === 'work-item-comment') {
    return `comment:${source.teamId}:${source.workItemId}:${source.commentId}`
  }
  if (source.type === 'document') return `document:${source.documentId}`
  return `slack:${source.channelId}:${source.ts}`
}

/**
 * Reports whether an error only means the caller can no longer read a source, which drops the
 * candidate instead of failing the search.
 *
 * @param error - Error from a source read.
 * @returns Whether the source is hidden or gone.
 */
function isHiddenSourceError(error: unknown): boolean {
  return isTeamIssueNotFoundError(error) ||
    (error instanceof ProjectDataError && (error.status === 403 || error.status === 404)) ||
    (error instanceof DocumentError && (error.status === 403 || error.status === 404))
}

/**
 * Creates the Slack read ports for a caller.
 *
 * @param principal - Caller.
 * @returns Ports that check each channel's Team or Project for the caller.
 */
function createSlackReadPorts(principal: WorkspacePrincipal): SlackMessageReadPorts {
  return {
    store: developerPlatformDependencies.slackIngest.store,
    canReadTarget: (target) => canReadSlackChannelTarget(principal, target),
    now: () => new Date(),
  }
}

/**
 * Reads a channel's current mapping and checks the caller against its target again, so that a
 * remap after the message list was read cannot hand the message to a caller who lost access.
 *
 * @param workspaceId - Workspace ID.
 * @param channelId - Channel ID.
 * @param ports - Slack read ports of the caller.
 * @returns The mapping revision and target, or undefined when the caller cannot read it now.
 */
async function readReadableChannel(
  workspaceId: string,
  channelId: string,
  ports: SlackMessageReadPorts,
): Promise<{ mappingRevision: number, target: SlackChannelTarget } | undefined> {
  const channel = await ports.store.getChannel(workspaceId, channelId)
  if (!channel?.target || !await ports.canReadTarget(channel.target)) return undefined
  return { mappingRevision: channel.mappingRevision, target: channel.target }
}

/**
 * Builds a Work Item candidate from its current detail.
 *
 * @param principal - Caller.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @param excerpt - Matching text from search, when found by search.
 * @returns The candidate, or undefined when the caller cannot read the Work Item.
 */
async function readWorkItemCandidate(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
  excerpt?: string,
): Promise<WorkspaceAskCandidate | undefined> {
  try {
    const { detail } = await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'viewer')
    const title = detail.issue.key ? `${detail.issue.key} ${detail.issue.title}` : detail.issue.title
    const shownExcerpt = toExcerpt(excerpt ?? detail.issue.description)
    return {
      source: { type: 'work-item', teamId, workItemId, expectedRevision: detail.issue.revision },
      title,
      ...(shownExcerpt ? { excerpt: shownExcerpt } : {}),
      href: `/teams/${encodeURIComponent(teamId)}/issues?issueId=${encodeURIComponent(workItemId)}`,
      occurredAt: detail.issue.updatedAt,
    }
  } catch (error) {
    if (isHiddenSourceError(error)) return undefined
    throw error
  }
}

/**
 * Builds a candidate from one Workspace search result, reading the source's current revision.
 *
 * @param principal - Caller.
 * @param result - Search result the caller can read.
 * @param documentAccess - Caller's Document access, read once per question.
 * @returns The candidate, or undefined when the source is gone or hidden.
 */
async function readSearchResultCandidate(
  principal: WorkspacePrincipal,
  result: WorkspaceSearchResult,
  documentAccess: () => ReturnType<typeof createWorkspaceSearchContext>,
): Promise<WorkspaceAskCandidate | undefined> {
  if (result.entityType === 'work-item') {
    const parsed = parseSearchWorkItemEntityIdForTeam(result.id, result.teamId)
    return parsed ? await readWorkItemCandidate(principal, parsed.teamId, parsed.issueId, result.body) : undefined
  }
  if (result.entityType === 'comment') {
    const match = result.id.match(/^team\/([^/]+)\/issue\/([^/]+)\/comment\/([^/]+)$/u)
    const [, teamId, workItemId, commentId] = match ?? []
    if (!teamId || !workItemId || !commentId) return undefined
    const parent = await readWorkItemCandidate(principal, teamId, workItemId)
    if (!parent) return undefined
    const comment = await workItemDependencies.collaboration.getCommentSnapshot({
      entityKey: createWorkItemCollaborationEntityKey(principal.directoryId, teamId, workItemId),
      commentId,
    })
    if (!comment || comment.deletedAt) return undefined
    const excerpt = toExcerpt(comment.bodyMarkdown)
    return {
      source: { type: 'work-item-comment', teamId, workItemId, commentId, expectedRevision: comment.version },
      title: parent.title,
      ...(excerpt ? { excerpt } : {}),
      href: parent.href,
      occurredAt: comment.updatedAt,
    }
  }
  if (result.entityType === 'document') {
    try {
      const { documentAccess: access } = await documentAccess()
      const document = await workItemDependencies.documents.get({
        workspaceId: principal.directoryId,
        documentId: result.id,
        access,
      })
      const excerpt = toExcerpt(result.body)
      return {
        source: { type: 'document', documentId: document.id, expectedRevision: document.revision },
        title: document.title,
        ...(excerpt ? { excerpt } : {}),
        href: `/documents/${encodeURIComponent(document.id)}`,
        occurredAt: document.updatedAt,
      }
    } catch (error) {
      if (isHiddenSourceError(error)) return undefined
      throw error
    }
  }
  return undefined
}

/**
 * Finds the sources a question may be answered from, limited to what the caller can read now
 * (ADR 0124). A Work Item key in the question brings that Work Item and the Slack messages that
 * mention it first; the question's terms then search Work Items, comments, Documents, and Slack.
 * Nothing is sent to an AI provider here.
 *
 * @param principal - Caller.
 * @param question - Question in the caller's words.
 * @returns Candidates, best first.
 */
export async function findWorkspaceAskCandidates(
  principal: WorkspacePrincipal,
  question: string,
): Promise<WorkspaceAskCandidatesResponse> {
  const terms = extractWorkspaceAskTerms(question)
  const key = findWorkspaceAskWorkItemKey(question)
  const slackPorts = createSlackReadPorts(principal)
  const first: WorkspaceAskCandidate[] = []
  let workItemKey: string | undefined
  if (key) {
    const location = await resolveReadableWorkItemKey(principal, key)
    const workItem = location
      ? await readWorkItemCandidate(principal, location.teamId, location.workItemId)
      : undefined
    if (location && workItem) {
      workItemKey = location.key
      first.push(workItem)
      const mentions = await listWorkItemSlackMessages(principal.directoryId, location.key, slackPorts)
      const channels = new Map<string, { mappingRevision: number, target: SlackChannelTarget } | undefined>()
      for (const message of mentions.messages.slice(0, KEY_SLACK_MESSAGE_LIMIT)) {
        if (!channels.has(message.channelId)) {
          channels.set(message.channelId, await readReadableChannel(principal.directoryId, message.channelId, slackPorts))
        }
        const channel = channels.get(message.channelId)
        if (!channel) continue
        first.push(toSlackCandidate(message, channel.mappingRevision, channel.target))
      }
    }
  }

  const scored: ScoredCandidate[] = []
  if (terms.length > 0) {
    const hits = new Map<string, { result: WorkspaceSearchResult, score: number }>()
    for (const term of terms.slice(0, WORKSPACE_SEARCH_TERM_LIMIT)) {
      const page = await searchWorkspaceForPrincipal(
        principal,
        { keyword: term, entityTypes: [...ASKABLE_ENTITY_TYPES] },
        { limit: WORKSPACE_SEARCH_RESULTS_PER_TERM },
      )
      for (const result of page.results) {
        const identity = `${result.entityType}:${result.id}`
        const hit = hits.get(identity)
        if (hit) hit.score += 1
        else hits.set(identity, { result, score: 1 })
      }
    }
    let searchContext: ReturnType<typeof createWorkspaceSearchContext> | undefined
    const documentAccess = () => {
      searchContext ??= createWorkspaceSearchContext(principal)
      return searchContext
    }
    const ranked = [...hits.values()]
      .sort((left, right) => right.score - left.score)
      .slice(0, WORKSPACE_ASK_MAX_CANDIDATES)
    for (const { result, score } of ranked) {
      const candidate = await readSearchResultCandidate(principal, result, documentAccess)
      if (candidate) scored.push({ candidate, score })
    }
    const slackMatches = await searchSlackMessages(
      principal.directoryId,
      terms,
      TERM_SLACK_MESSAGE_LIMIT,
      slackPorts,
    )
    for (const match of slackMatches) {
      scored.push({
        candidate: toSlackCandidate(match.message, match.mappingRevision, match.target),
        score: match.score,
      })
    }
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
  }
}

/**
 * Builds a Slack message candidate.
 *
 * @param message - Message as a reader sees it.
 * @param mappingRevision - Channel mapping revision the caller's access was checked against.
 * @param target - Team or Project the channel is mapped to, which the in-app link opens.
 * @returns The candidate.
 */
function toSlackCandidate(
  message: SlackMessageView,
  mappingRevision: number,
  target: SlackChannelTarget,
): WorkspaceAskCandidate {
  const channel = message.channelName ? `#${message.channelName}` : 'Slack'
  const excerpt = toExcerpt(message.text)
  return {
    source: { type: 'slack-message', channelId: message.channelId, ts: message.ts, expectedRevision: mappingRevision },
    title: message.authorName ? `${channel} ${message.authorName}` : channel,
    ...(excerpt ? { excerpt } : {}),
    href: target.kind === 'team'
      ? `/teams/${encodeURIComponent(target.teamId)}/overview`
      : `/projects/${encodeURIComponent(target.projectId)}/overview`,
    externalUrl: message.permalink,
    occurredAt: message.postedAt,
  }
}

/**
 * Creates the Public API question source search, evaluating the credential owner's current
 * permissions exactly as a signed-in member's (ADR 0124).
 *
 * @returns The service.
 */
export function createCanonicalPublicAskService(): PublicAskService {
  return {
    async findCandidates(credential, question) {
      const principal = await resolveDeveloperCredentialPrincipal(credential, {
        permission: 'work-items.read',
        alternativePermissions: ['documents.read', 'documents.write', 'documents.manage'],
        evaluateProjectScopes: true,
      })
      return await findWorkspaceAskCandidates(principal, question)
    },
  }
}

/**
 * Registers the question candidate route (ADR 0124).
 *
 * @param routeApp - Hono application that receives the routes.
 */
export function registerWorkspaceAskRoutes(routeApp: Hono): void {
  /** Finds the sources the caller can read that may answer a question; no AI call is made. */
  routeApp.post('/api/ask/candidates', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    let request: WorkspaceAskCandidatesRequest
    try {
      request = parseWorkspaceAskCandidatesRequest(await readJson<unknown>(c.req))
    } catch (error) {
      return c.json({
        code: 'InvalidAskRequest',
        message: error instanceof TypeError ? error.message : 'The request is invalid.',
      }, 400)
    }
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessRead(principal)
      c.header('Cache-Control', 'private, no-store')
      return c.json(await findWorkspaceAskCandidates(principal, request.question))
    } catch (error) {
      return toWorkspaceSearchErrorResponse(c, error)
    }
  })
}
