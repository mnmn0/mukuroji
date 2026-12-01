import {
  isWorkspaceAskExternalUrl,
  type SearchEntityType,
  parseWorkspaceAskCandidatesRequest,
  type SlackChannelTarget,
  type SlackMessageView,
  type WorkspaceAskCandidate,
  type WorkspaceAskCandidatesRequest,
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
import { WorkspaceAccessError } from '../../modules/workspace-access/workspace-access'
import { findWorkspaceAskCandidates, type WorkspaceAskPorts, type WorkspaceAskSearchHit } from '../../modules/workspace-ask'
import { developerPlatformDependencies, workItemDependencies } from '../shared/app-dependencies'
import { PublicApiServiceError, type PublicAskService } from '../../modules/developer-platform/public-api'
import { resolveWorkspaceMemberPrincipal } from '../shared/developer-platform-access'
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

/** Longest excerpt returned with a candidate, in characters. */
const EXCERPT_LIMIT = 500

/** Entity types of Workspace search that a question may cite. */
const ASKABLE_ENTITY_TYPES = ['work-item', 'comment', 'document'] as const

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
 * The caller's principal for each kind of question source. Each kind is authorized with its own
 * permission, so a role that grants only Documents never reads a Work Item and the reverse
 * (ADR 0124). A kind the caller cannot read is left out.
 */
type WorkspaceAskAccess = {
  /** Principal authorized for Work Items, their comments, and the Slack channels mapped to them. */
  workItems?: WorkspacePrincipal
  /** Principal authorized for Documents. */
  documents?: WorkspacePrincipal
}

/** Search entity types each kind of access may return. */
const WORK_ITEM_ENTITY_TYPES = ['work-item', 'comment'] as const
/** Search entity types that Document access may return. */
const DOCUMENT_ENTITY_TYPES = ['document'] as const

/**
 * Builds the question reads for a caller, each evaluated with the caller's current permissions
 * for that kind of source (ADR 0124).
 *
 * @param access - Caller's principal for each kind of source.
 * @returns Ports of the question use case.
 */
function createWorkspaceAskPorts(access: WorkspaceAskAccess): WorkspaceAskPorts {
  const workItemPrincipal = access.workItems
  const documentPrincipal = access.documents
  const slackPorts = workItemPrincipal ? createSlackReadPorts(workItemPrincipal) : undefined
  let searchContext: ReturnType<typeof createWorkspaceSearchContext> | undefined
  const documentAccess = (principal: WorkspacePrincipal) => () => {
    searchContext ??= createWorkspaceSearchContext(principal)
    return searchContext
  }
  // One search covers both kinds when the same principal reads both.
  const searches: Array<{ principal: WorkspacePrincipal, entityTypes: SearchEntityType[] }> =
    workItemPrincipal && workItemPrincipal === documentPrincipal
      ? [{ principal: workItemPrincipal, entityTypes: [...ASKABLE_ENTITY_TYPES] }]
      : [
          ...(workItemPrincipal ? [{ principal: workItemPrincipal, entityTypes: [...WORK_ITEM_ENTITY_TYPES] }] : []),
          ...(documentPrincipal ? [{ principal: documentPrincipal, entityTypes: [...DOCUMENT_ENTITY_TYPES] }] : []),
        ]
  return {
    resolveWorkItemKey: async (key) =>
      workItemPrincipal ? await resolveReadableWorkItemKey(workItemPrincipal, key) : undefined,
    readWorkItem: async (teamId, workItemId) =>
      workItemPrincipal ? await readWorkItemCandidate(workItemPrincipal, teamId, workItemId) : undefined,
    async listKeySlackMessages(key, limit) {
      if (!workItemPrincipal || !slackPorts) return []
      const mentions = await listWorkItemSlackMessages(workItemPrincipal.directoryId, key, slackPorts)
      const channels = new Map<string, { mappingRevision: number, target: SlackChannelTarget } | undefined>()
      const candidates: WorkspaceAskCandidate[] = []
      for (const message of mentions.messages.slice(0, limit)) {
        if (!channels.has(message.channelId)) {
          channels.set(message.channelId, await readReadableChannel(workItemPrincipal.directoryId, message.channelId, slackPorts))
        }
        const channel = channels.get(message.channelId)
        if (channel) candidates.push(toSlackCandidate(message, channel.mappingRevision, channel.target))
      }
      return candidates
    },
    async searchWorkspace(term, limit) {
      const hits: WorkspaceAskSearchHit[] = []
      for (const search of searches) {
        const page = await searchWorkspaceForPrincipal(
          search.principal,
          { keyword: term, entityTypes: search.entityTypes },
          { limit },
        )
        for (const result of page.results) {
          hits.push({ identity: JSON.stringify([result.entityType, result.id]), result })
        }
      }
      return hits
    },
    async readSearchHit(hit) {
      const principal = hit.result.entityType === 'document' ? documentPrincipal : workItemPrincipal
      if (!principal) return undefined
      return await readSearchResultCandidate(principal, hit.result, documentAccess(principal))
    },
    async searchSlack(terms, limit) {
      if (!workItemPrincipal || !slackPorts) return []
      const matches = await searchSlackMessages(workItemPrincipal.directoryId, terms, limit, slackPorts)
      return matches.map((match) => ({
        candidate: toSlackCandidate(match.message, match.mappingRevision, match.target),
        score: match.score,
      }))
    },
  }
}

/**
 * Reports whether an error only means the caller lacks one permission, so the question goes on
 * with the other kinds of sources.
 *
 * @param error - Error from resolving a principal.
 * @returns Whether the permission is denied.
 */
function isPermissionDenied(error: unknown): boolean {
  return (error instanceof WorkspaceAccessError || error instanceof PublicApiServiceError) && error.status === 403
}

/**
 * Resolves the member's principal for each kind of source with that kind's own permission,
 * evaluating Team and Project scoped Enterprise grants.
 *
 * @param workspaceId - Workspace ID.
 * @param memberUserId - Member's user key.
 * @returns Principal per kind; fails with the first denial when the member can read neither.
 */
async function resolveWorkspaceAskAccess(workspaceId: string, memberUserId: string): Promise<WorkspaceAskAccess> {
  const resolve = async (permission: 'work-items.read' | 'documents.read') => {
    try {
      return {
        principal: await resolveWorkspaceMemberPrincipal(workspaceId, memberUserId, {
          permission,
          ...(permission === 'documents.read' ? { alternativePermissions: ['documents.write', 'documents.manage'] } : {}),
          evaluateProjectScopes: true,
        }),
      }
    } catch (error) {
      if (isPermissionDenied(error)) return { error }
      throw error
    }
  }
  const [workItems, documents] = await Promise.all([resolve('work-items.read'), resolve('documents.read')])
  if (!workItems.principal && !documents.principal) throw workItems.error
  return {
    ...(workItems.principal ? { workItems: workItems.principal } : {}),
    ...(documents.principal ? { documents: documents.principal } : {}),
  }
}

/**
 * Resolves a signed-in member's access per kind of source. A member without Enterprise roles
 * reads with their Workspace and Project roles, the same for every kind; a member with Enterprise
 * roles has each kind evaluated with its own permission and scoped grants.
 *
 * @param principal - Authenticated member.
 * @returns Principal per kind.
 */
async function resolveSignedInWorkspaceAskAccess(principal: WorkspacePrincipal): Promise<WorkspaceAskAccess> {
  if (principal.isSystemAdmin ||
    principal.enterpriseAuthorizationEvaluation === undefined ||
    principal.principalKind === 'service-account' ||
    principal.principalKind === 'break-glass') {
    return { workItems: principal, documents: principal }
  }
  return await resolveWorkspaceAskAccess(principal.directoryId, principal.userKey)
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
    // A stored permalink is shown and handed to agents only when it is a real Slack link.
    ...(isWorkspaceAskExternalUrl(message.permalink) ? { externalUrl: message.permalink } : {}),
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
      const access = await resolveWorkspaceAskAccess(credential.workspaceId, credential.subjectUserId)
      return await findWorkspaceAskCandidates(question, createWorkspaceAskPorts(access))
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
      const access = await resolveSignedInWorkspaceAskAccess(principal)
      return c.json(await findWorkspaceAskCandidates(request.question, createWorkspaceAskPorts(access)))
    } catch (error) {
      return toWorkspaceSearchErrorResponse(c, error)
    }
  })
}
