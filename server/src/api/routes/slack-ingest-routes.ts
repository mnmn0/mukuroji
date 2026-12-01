import {
  isSlackChannelId,
  parseUpdateSlackChannelTargetRequest,
  parseUpdateSlackIngestSettingsRequest,
  type SlackChannelTarget,
} from '@mukuroji/contracts'
import type { Context, Hono } from 'hono'
import {
  listWorkItemSlackMessages,
  readSlackEventBody,
  readSlackIngestStatus,
  receiveSlackEvent,
  receiveSlackInteraction,
  SlackIngestError,
  updateSlackChannelTarget,
  updateSlackIngestSettings,
  type SlackDecisionRecordRequest,
  type SlackDecisionRecordResult,
  type SlackIngestErrorCategory,
} from '../../modules/slack-ingest'
import { resolveDeveloperCredentialPrincipal } from '../shared/developer-platform-access'
import { recordProjectDecisionEntry } from './project-decision-log-routes'
import { developerPlatformDependencies, workspaceDependencies } from '../shared/app-dependencies'
import { readBearerAccessToken, readJson } from '../shared/http'
import {
  createApiMutationContext,
  requireWorkspaceAdministration,
  requireWorkspaceBusinessRead,
  requireWorkspaceBusinessWrite,
  toProjectDataErrorResponse,
  type WorkspacePrincipal,
} from '../shared/project-access'
import { authenticateWorkspacePrincipal } from '../shared/request-authorization'
import { canReadSlackChannelTarget } from '../shared/slack-channel-target-access'
import { loadAuthorizedTeamIssue } from '../shared/work-item-access'
import { enforceActiveTenantForWorkspace } from '../shared/workspace-access'

/** HTTP status of each Slack ingest error category. */
const CATEGORY_STATUS = {
  'invalid-input': 400,
  'not-found': 404,
  conflict: 409,
  'not-configured': 503,
  unavailable: 503,
} as const satisfies Record<SlackIngestErrorCategory, number>

/**
 * Registers the Slack channel ingest routes (#828, ADR 0113).
 *
 * `/api/public/slack/events` is Slack's Events API request URL: it needs no sign-in and accepts
 * only requests signed with the Slack app's signing secret. The Workspace routes let an
 * administrator map channels and set the retention, and the Work Item route lists the messages
 * that mention the Work Item's key in channels the caller can read.
 *
 * @param routeApp - Hono app the routes are added to.
 */
export function registerSlackIngestRoutes(routeApp: Hono): void {
  /** Receives one Slack Events API request. */
  routeApp.post('/api/public/slack/events', async (c) => {
    c.header('Cache-Control', 'no-store')
    try {
      const deps = developerPlatformDependencies.slackIngest
      const body = await readSlackEventBody(c.req.raw)
      if (body.kind === 'too-large') return c.json({ code: 'SlackEventTooLarge' }, 413)
      if (body.kind === 'invalid-encoding') return c.json({ code: 'SlackEventInvalid' }, 400)
      const response = await receiveSlackEvent({
        rawBody: body.text,
        timestamp: c.req.header('X-Slack-Request-Timestamp'),
        signature: c.req.header('X-Slack-Signature'),
        now: new Date(),
      }, {
        config: deps.config,
        queue: deps.queue,
        assertWorkspaceActive: enforceActiveTenantForWorkspace,
      })
      return c.json(response.body, response.status)
    } catch (error) {
      console.error('Slack event request failed.', {
        requestId: c.req.header('X-Request-Id'),
        error: error instanceof Error ? { name: error.name, message: error.message } : 'unknown',
      })
      // Slack retries a failed delivery, and the worker's writes make a retry harmless.
      return c.json({ code: 'SlackEventUnavailable' }, 503)
    }
  })

  /**
   * Receives one Slack interactivity request: the "決定として記録" message shortcut and the
   * submission of its modal (#830, ADR 0125). Slack signs it like an Events API request.
   */
  routeApp.post('/api/public/slack/interactions', async (c) => {
    c.header('Cache-Control', 'no-store')
    try {
      const deps = developerPlatformDependencies.slackIngest
      const body = await readSlackEventBody(c.req.raw)
      if (body.kind === 'too-large') return c.json({ code: 'SlackInteractionTooLarge' }, 413)
      if (body.kind === 'invalid-encoding') return c.json({ code: 'SlackInteractionInvalid' }, 400)
      const response = await receiveSlackInteraction({
        rawBody: body.text,
        timestamp: c.req.header('X-Slack-Request-Timestamp'),
        signature: c.req.header('X-Slack-Signature'),
        now: new Date(),
      }, {
        config: deps.config,
        store: deps.store,
        createSlackWebApi: deps.createSlackWebApi,
        assertWorkspaceActive: enforceActiveTenantForWorkspace,
        recordDecision: (request) => recordSlackDecision(c, request),
      })
      if (response.status !== 200) return c.json(response.body, response.status)
      // Slack reads an empty 200 as "done" and a JSON body as a change to the submitted modal.
      return response.body ? c.json(response.body, 200) : c.body(null, 200)
    } catch (error) {
      console.error('Slack interaction request failed.', {
        requestId: c.req.header('X-Request-Id'),
        error: error instanceof Error ? { name: error.name, message: error.message } : 'unknown',
      })
      return c.json({ code: 'SlackInteractionUnavailable' }, 503)
    }
  })

  /** Returns the Slack app status, the retention, and the channels the bot has joined. */
  routeApp.get('/api/workspace/slack-ingest', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessRead(principal)
      requireWorkspaceAdministration(principal)
      c.header('Cache-Control', 'no-store')
      return c.json(await readSlackIngestStatus(principal.directoryId, developerPlatformDependencies.slackIngest))
    } catch (error) {
      return toSlackIngestErrorResponse(c, error)
    }
  })

  /** Changes how long messages are kept. */
  routeApp.put('/api/workspace/slack-ingest/settings', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const body = await readJson<unknown>(c.req)
      const request = parseBody(() => parseUpdateSlackIngestSettingsRequest(body))
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessWrite(principal)
      requireWorkspaceAdministration(principal)
      return c.json(await updateSlackIngestSettings(
        principal.directoryId,
        request,
        developerPlatformDependencies.slackIngest,
        { context: createApiMutationContext(c, principal, request), now: new Date().toISOString() },
      ))
    } catch (error) {
      return toSlackIngestErrorResponse(c, error)
    }
  })

  /** Maps a channel to a Team or Project, or unmaps it. */
  routeApp.put('/api/workspace/slack-ingest/channels/:channelId/target', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const channelId = c.req.param('channelId')
      if (!isSlackChannelId(channelId)) {
        throw new SlackIngestError('invalid-input', 'InvalidSlackChannel', 'The channel ID is invalid.')
      }
      const body = await readJson<unknown>(c.req)
      const request = parseBody(() => parseUpdateSlackChannelTargetRequest(body))
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessWrite(principal)
      requireWorkspaceAdministration(principal)
      if (request.target) await requireTargetExists(principal, request.target)
      return c.json(await updateSlackChannelTarget(
        principal.directoryId,
        channelId,
        request.target,
        developerPlatformDependencies.slackIngest,
        {
          context: createApiMutationContext(c, principal, { channelId, target: request.target }),
          now: new Date().toISOString(),
        },
      ))
    } catch (error) {
      return toSlackIngestErrorResponse(c, error)
    }
  })

  /** Lists the Slack messages that mention a Work Item's key. */
  routeApp.get('/api/teams/:teamId/issues/:issueId/slack-messages', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const teamId = c.req.param('teamId')
      const issueId = c.req.param('issueId')
      if (!teamId || !issueId) {
        throw new SlackIngestError('invalid-input', 'InvalidWorkItem', 'Team ID and Work Item ID are required.')
      }
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      // Guests read like other Work Item viewers: the Work Item and channel target checks decide.
      const { detail } = await loadAuthorizedTeamIssue(principal, teamId, issueId, 'viewer')
      c.header('Cache-Control', 'no-store')
      const key = detail.issue.key
      if (!key) return c.json({ messages: [], truncated: false })
      return c.json(await listWorkItemSlackMessages(principal.directoryId, key, {
        store: developerPlatformDependencies.slackIngest.store,
        canReadTarget: (target) => canReadSlackChannelTarget(principal, target),
        now: () => new Date(),
      }))
    } catch (error) {
      return toSlackIngestErrorResponse(c, error)
    }
  })
}

/**
 * Records a decision from the Slack shortcut as the Mukuroji member the Slack user maps to.
 *
 * The member's current Workspace membership and RBAC are resolved the same way as for the
 * member's own API credentials, with `projects.write` on the Project, and the decision log then
 * applies the same checks as its screen. The origin is set to `slack` here, never from Slack's input.
 *
 * @param c - Hono request context, used for the audit context.
 * @param request - Decision, member, and idempotency key from the shortcut.
 * @returns Whether the decision was recorded, or why the log refused it.
 * @throws The error of an unexpected failure.
 */
async function recordSlackDecision(c: Context, request: SlackDecisionRecordRequest): Promise<SlackDecisionRecordResult> {
  try {
    const principal = await resolveDeveloperCredentialPrincipal({
      kind: 'oauth-token',
      workspaceId: request.workspaceId,
      credentialId: `slack:${request.slackUserId}`,
      subjectUserId: request.memberKey,
      scopes: [],
    }, { permission: 'projects.write', teamId: request.teamId, projectId: request.projectId })
    await recordProjectDecisionEntry(c, principal, request.teamId, request.projectId, async () => request.body, {
      origin: 'slack',
      idempotencyKey: request.idempotencyKey,
      // A remap, unmap, or bot leave after the shortcut read the channel cancels the record.
      additionalCallerAuthorization: [
        developerPlatformDependencies.slackIngest.createChannelMappingFence(
          request.workspaceId,
          request.channel.channelId,
          request.channel.mappingRevision,
        ),
      ],
    })
    return { status: 'recorded' }
  } catch (error) {
    const status = readErrorStatus(error)
    if (status === 401 || status === 403 || status === 404) return { status: 'refused', reason: 'forbidden' }
    if (status === 400) return { status: 'refused', reason: 'invalid' }
    if (status === 409) {
      // Only a reused key means this modal already recorded other content; any other conflict is a
      // fence, such as the channel mapping or the member's access, that changed before the commit.
      return { status: 'refused', reason: readErrorCode(error) === 'ProjectDecisionEntryIdempotencyConflict' ? 'conflict' : 'changed' }
    }
    if (status === 413) return { status: 'refused', reason: 'full' }
    // A 5xx or an error without a status, such as a dropped DynamoDB call, keeps the form open: the
    // same modal sends the same idempotency key, so a record that did commit is not repeated.
    console.warn('Slack decision could not be recorded.', {
      status,
      error: error instanceof Error ? { name: error.name, message: error.message } : 'unknown',
    })
    return { status: 'refused', reason: 'unavailable' }
  }
}

/**
 * Reads the stable code an access or decision log error carries.
 *
 * @param error - Thrown value.
 * @returns The code, or `undefined` for an error without one.
 */
function readErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

/**
 * Reads the HTTP status an access or decision log error carries.
 *
 * @param error - Thrown value.
 * @returns The status, or `undefined` for an error without one.
 */
function readErrorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) return undefined
  return typeof error.status === 'number' ? error.status : undefined
}

/**
 * Runs a contract parser and maps its failure to an input error.
 *
 * @param parse - Parser call.
 * @returns The parsed request.
 * @throws SlackIngestError `invalid-input` when the parser rejects the body.
 */
function parseBody<T>(parse: () => T): T {
  try {
    return parse()
  } catch (error) {
    if (error instanceof TypeError) throw new SlackIngestError('invalid-input', 'InvalidSlackIngestRequest', error.message)
    throw error
  }
}

/**
 * Requires a mapping target to name an existing Team, or a Project of that Team.
 *
 * @param principal - Administrator.
 * @param target - Requested target.
 * @throws SlackIngestError `invalid-input` when the Team or Project does not exist.
 */
async function requireTargetExists(principal: WorkspacePrincipal, target: SlackChannelTarget): Promise<void> {
  const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(principal.directoryId, 'ja')
  const team = directory.teams.find((candidate) => candidate.id === target.teamId)
  const exists = team !== undefined &&
    (target.kind === 'team' || team.projects.some((project) => project.id === target.projectId))
  if (!exists) throw new SlackIngestError('invalid-input', 'SlackChannelTargetNotFound', 'The Team or Project does not exist.')
}

/**
 * Maps a Slack ingest route error to its response.
 *
 * @param c - Request context.
 * @param error - Thrown error.
 * @returns The response.
 */
function toSlackIngestErrorResponse(c: Context, error: unknown) {
  if (error instanceof SlackIngestError) {
    const status = CATEGORY_STATUS[error.category]
    if (status >= 500) {
      console.error('Slack ingest request failed.', { requestId: c.req.header('X-Request-Id'), code: error.code })
    }
    return c.json({ code: error.code, message: error.message }, status)
  }
  return toProjectDataErrorResponse(c, error)
}
