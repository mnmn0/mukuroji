import {
  isWorkspaceAskExternalUrl,
  type SearchEntityType,
  parseWorkspaceAskCandidatesRequest,
  type SlackChannelTarget,
  type SlackMessageView,
  type WorkspaceAskCandidate,
  type WorkspaceAskCandidatesRequest,
  type WorkspaceAskTimelineEffort,
  type WorkspaceAskTimelineEvent,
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
import { listReadableWorkItemGitHubActivity, type GitHubActivityRecord } from '../../modules/github-integration'
import { isTeamIssueNotFoundError } from '../../modules/work-items'
import {
  findWorkspaceAskCandidates,
  type WorkspaceAskPorts,
  type WorkspaceAskSearchHit,
  type WorkspaceAskWorkItemHistory,
} from '../../modules/workspace-ask'
import { readAgentRunCostAccess } from '../shared/agent-run-cost-access'
import { readAgentRunUsage } from '../shared/agent-run-usage-access'
import { developerPlatformDependencies, requireAppDependencies, workItemDependencies } from '../shared/app-dependencies'
import type { PublicAskService } from '../../modules/developer-platform/public-api'
import {
  resolveSignedInWorkspaceAskAccess,
  resolveWorkspaceAskAccess,
  type WorkspaceAskAccess,
} from '../shared/workspace-ask-access'
import { readBearerAccessToken, readJson } from '../shared/http'
import { requireTeamPermission, requireWorkspaceBusinessRead, type WorkspacePrincipal } from '../shared/project-access'
import { projectAccessAllows } from '../shared/workspace-access'
import { authenticateWorkspacePrincipal } from '../shared/request-authorization'
import { resolveReadableWorkItemKey } from '../shared/project-directory-visibility'
import {
  createWorkspaceSearchContext,
  parseSearchWorkItemEntityIdForTeam,
  toWorkspaceSearchErrorResponse,
} from '../shared/search-access'
import { canReadGitHubRepositoryLink } from '../shared/github-repository-link-access'
import { canReadSlackChannelTarget } from '../shared/slack-channel-target-access'
import { loadAuthorizedTeamIssue } from '../shared/work-item-access'
import { createDocumentWorkspaceSearchBody } from '../../modules/workspace-search'
import { searchWorkspaceForPrincipal } from './search-routes'

/** Longest excerpt returned with a candidate, in characters. */
const EXCERPT_LIMIT = 500

/**
 * Workspace search pages read per term and kind of access. Each page evaluates a bounded number
 * of rows, so this caps the rows one question reads before it reports an incomplete search.
 */
const SEARCH_PAGES_PER_TERM = 3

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
 * @returns The candidate, or undefined when the caller cannot read the Work Item.
 */
async function readWorkItemCandidate(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
): Promise<WorkspaceAskCandidate | undefined> {
  try {
    const { detail } = await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'viewer')
    const title = detail.issue.key ? `${detail.issue.key} ${detail.issue.title}` : detail.issue.title
    // The excerpt comes from the same read as the revision, never from the search index, so the
    // shown text and the revision that grounds an answer describe one snapshot.
    const shownExcerpt = toExcerpt(detail.issue.description)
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
    return parsed ? await readWorkItemCandidate(principal, parsed.teamId, parsed.issueId) : undefined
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
      const excerpt = toExcerpt(createDocumentWorkspaceSearchBody(document))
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
  /**
   * Builds the lazy Document access context a search hit is read with, created once per request.
   *
   * @param principal - Principal the Document is read as.
   * @returns A function that returns the shared search context.
   */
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
      let incomplete = false
      for (const search of searches) {
        // Each search page reads a bounded number of rows and can come back short with a cursor
        // when matches lie further on, so follow the cursor for a few pages, then say the search
        // stopped early instead of reporting that nothing matched. A cursor left after the result
        // limit also means matches went unread, so it is reported the same way.
        let found = 0
        let cursor: string | undefined
        for (let pageCount = 0; pageCount < SEARCH_PAGES_PER_TERM; pageCount += 1) {
          const page = await searchWorkspaceForPrincipal(
            search.principal,
            { keyword: term, entityTypes: search.entityTypes },
            { limit: limit - found, ...(cursor ? { cursor } : {}) },
          )
          for (const result of page.results) {
            hits.push({ identity: JSON.stringify([result.entityType, result.id]), result })
          }
          found += page.results.length
          cursor = page.nextCursor
          if (!cursor || found >= limit) break
        }
        if (cursor) incomplete = true
      }
      return { hits, incomplete }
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
    async listWorkItemGitHubActivity(teamId, workItemId, terms) {
      if (!workItemPrincipal) return { candidates: [], incomplete: false }
      const key = await readWorkItemKey(workItemPrincipal, teamId, workItemId)
      if (!key) return { candidates: [], incomplete: false }
      const integration = workItemDependencies.githubIntegration
      const { items, truncated } = await listReadableWorkItemGitHubActivity(
        { links: integration.store, store: integration.activity.store },
        workItemPrincipal.directoryId,
        key,
        { canReadLink: (link) => canReadGitHubRepositoryLink(workItemPrincipal, link) },
      )
      return {
        candidates: items.map(({ record, link }) => {
          const text = normalizeSearchText(`${record.title}\n${record.body}`)
          return {
            candidate: toGitHubCandidate(record, link),
            score: terms.filter((term) => text.includes(term)).length,
          }
        }),
        incomplete: truncated,
      }
    },
    readWorkItemHistory: async (teamId, workItemId) =>
      workItemPrincipal ? await readWorkItemHistory(workItemPrincipal, teamId, workItemId) : undefined,
  }
}

/** Newest Agent Runs of a Work Item read for its timeline. */
const TIMELINE_AGENT_RUN_LIMIT = 20

/** Oldest time records read for a Work Item timeline, in days before now. */
const TIMELINE_EFFORT_DAYS = 365

/**
 * Reads a Work Item's creation, last update, recorded time, and Agent Runs for its timeline
 * (ADR 0128). Every member's time counts, as in the Work Item's time report, but only in the
 * Projects the caller can read; the AI cost counts only the runs whose cost the caller may see
 * (ADR 0111).
 *
 * @param principal - Caller.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @returns The history, or undefined when the caller cannot read the Work Item.
 */
async function readWorkItemHistory(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
): Promise<WorkspaceAskWorkItemHistory | undefined> {
  let detail: Awaited<ReturnType<typeof loadAuthorizedTeamIssue>>['detail']
  try {
    detail = (await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'viewer')).detail
  } catch (error) {
    if (isHiddenSourceError(error)) return undefined
    throw error
  }
  const { issue } = detail
  const href = `/teams/${encodeURIComponent(teamId)}/issues?issueId=${encodeURIComponent(workItemId)}`
  const title = issue.key ? `${issue.key} ${issue.title}` : issue.title
  const events: WorkspaceAskTimelineEvent[] = [{ at: issue.createdAt, kind: 'work-item-created', title, href }]
  if (issue.updatedAt !== issue.createdAt) events.push({ at: issue.updatedAt, kind: 'work-item-updated', title, href })

  const page = await workItemDependencies.agentRuns.listWorkItemRuns(principal.directoryId, teamId, workItemId, undefined, TIMELINE_AGENT_RUN_LIMIT)
  const costAccess = await readAgentRunCostAccess(principal, teamId)
  let costMicroUsd = 0
  let costSeen = false
  let costPartial = false
  for (const run of page.runs) {
    events.push({ at: run.startedAt, kind: 'agent-run', title: run.agentName, href })
    const allowed = costAccess.allows(run, issue.assignedProjectId)
    if (!allowed) {
      costPartial = true
      continue
    }
    const usage = await readAgentRunUsage(principal.directoryId, run, true)
    if (usage?.hasMore) costPartial = true
    if (usage?.estimatedCostMicroUsd !== undefined) {
      costMicroUsd += usage.estimatedCostMicroUsd
      costSeen = true
    }
  }
  const effort = await readWorkItemEffort(principal, teamId, workItemId, issue.createdAt)
  return {
    events,
    ...(effort ? { effort: effort.effort } : {}),
    agentRuns: {
      count: page.runs.length,
      ...(costSeen ? { estimatedCostUsd: costMicroUsd / 1_000_000 } : {}),
      ...(costPartial ? { costPartial: true as const } : {}),
    },
    incomplete: page.nextCursor !== undefined,
  }
}

/**
 * Totals the time every member recorded on a Work Item since its creation, at most
 * {@link TIMELINE_EFFORT_DAYS} days back, in the Projects the caller can read and outside Projects.
 *
 * @param principal - Caller.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @param createdAt - Work Item creation time.
 * @returns The total, or undefined when the caller cannot read the Team's time records.
 */
async function readWorkItemEffort(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
  createdAt: string,
): Promise<{ effort: WorkspaceAskTimelineEffort } | undefined> {
  try {
    const context = await requireTeamPermission(principal, teamId, 'viewer')
    const projectIds = principal.isSystemAdmin
      ? undefined
      : new Set((context.projectAccesses ?? [])
        .filter((access) => projectAccessAllows(access, 'viewer'))
        .map((access) => access.projectId))
    const now = new Date()
    const earliest = new Date(now.getTime() - TIMELINE_EFFORT_DAYS * 86_400_000).toISOString()
    const since = createdAt > earliest ? createdAt : earliest
    if (Date.parse(since) >= now.getTime()) {
      return { effort: { recordedMinutes: 0, entryCount: 0, since } }
    }
    const entries = await requireAppDependencies().timeTracking.timeTrackingService.listAllEntries({
      workspaceId: principal.directoryId,
      teamId,
      from: since,
      to: now.toISOString(),
      ...(projectIds ? { projectIds } : {}),
      includeUnassigned: true,
    })
    const matching = entries.filter((entry) => entry.workItemId === workItemId)
    return {
      effort: {
        recordedMinutes: matching.reduce((total, entry) => total + entry.durationMinutes, 0),
        entryCount: matching.length,
        since,
      },
    }
  } catch (error) {
    if (error instanceof ProjectDataError && (error.status === 403 || error.status === 404)) return undefined
    throw error
  }
}

/**
 * Reads a Work Item's current key with the caller's permission.
 *
 * @param principal - Caller.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @returns The key, or undefined when the Work Item has none or the caller cannot read it.
 */
async function readWorkItemKey(principal: WorkspacePrincipal, teamId: string, workItemId: string): Promise<string | undefined> {
  try {
    const { detail } = await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'viewer')
    return detail.issue.key
  } catch (error) {
    if (isHiddenSourceError(error)) return undefined
    throw error
  }
}

/**
 * Normalizes text the same way the question terms are, so the comparison ignores case and
 * full-width forms.
 *
 * @param value - Text.
 * @returns Normalized text.
 */
function normalizeSearchText(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase()
}

/**
 * Builds a GitHub item candidate.
 *
 * @param record - Ingested copy the caller may read.
 * @param link - Repository link it was read under; its revision grounds the answer.
 * @returns The candidate.
 */
function toGitHubCandidate(record: GitHubActivityRecord, link: GitHubRepositoryLinkView): WorkspaceAskCandidate {
  const reference = record.itemType === 'commit'
    ? `${record.repository}@${record.itemId.slice(0, 7)}`
    : record.number !== undefined
      ? `${record.repository}#${record.number}`
      : record.repository
  const excerpt = toExcerpt(record.body) ?? toExcerpt(record.title)
  return {
    source: {
      type: 'github-activity',
      repositoryId: record.repositoryId,
      itemType: record.itemType,
      itemId: record.itemId,
      expectedRevision: link.revision,
    },
    title: `${reference} ${record.title}`,
    ...(excerpt ? { excerpt } : {}),
    href: link.projectId === undefined
      ? `/teams/${encodeURIComponent(link.teamId)}/overview`
      : `/projects/${encodeURIComponent(link.projectId)}/overview`,
    // A stored link is shown and handed to agents only when it is a real GitHub link.
    ...(isWorkspaceAskExternalUrl(record.url) ? { externalUrl: record.url } : {}),
    occurredAt: record.updatedAt,
  }
}

/** The parts of a repository link a GitHub candidate is built from. */
type GitHubRepositoryLinkView = {
  /** Link revision. */
  revision: number
  /** Linked Team. */
  teamId: string
  /** Linked Project, if any. */
  projectId?: string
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
