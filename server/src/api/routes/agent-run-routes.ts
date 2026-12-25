import type { Context, Hono } from 'hono'
import { CognitoServiceError } from '../../modules/authentication'
import { AgentDispatchError, AgentRunError, type AgentDispatchErrorCode, readAgentRunId, readAnswerAgentRunReportRequest } from '../../modules/agent-runs'
import { CollaborationError } from '../../modules/collaboration'
import { ProjectDataError } from '../../modules/directory'
import { isTeamIssueNotFoundError } from '../../modules/work-items'
import { WorkspaceAccessError } from '../../modules/workspace-access/workspace-access'
import { toCollaborationErrorResponse } from '../shared/collaboration-access'
import { toCognitoDirectoryErrorResponse } from '../shared/enterprise-access'
import { createRequestMutationContext, readBearerAccessToken, readJson } from '../shared/http'
import { toProjectDataErrorResponse } from '../shared/project-access'
import { authenticateWorkspacePrincipal } from '../shared/request-authorization'
import { toWorkspaceAccessErrorResponse } from '../shared/workspace-access'
import {
  getWebAgentSettings,
  getWebWorkspaceAgentDefaults,
  listWebTeamAgentRunBoard,
  readFactoryBoardContinuation,
  listWebWorkItemAgentRunReports,
  listWebWorkItemAgentRuns,
  releaseWebAgentRun,
  updateWebAgentSettings,
  updateWebWorkspaceAgentDefaults,
} from './web-agent-run-service'
import {
  getWebProjectAgentPolicy,
  updateWebProjectAgentPolicy,
} from './web-project-agent-policy-service'
import {
  WORK_ITEM_AGENT_COST_LIMIT_FORBIDDEN_CODE,
  getWebWorkItemAgentCostLimit,
  updateWebWorkItemAgentCostLimit,
} from './web-work-item-agent-cost-limit-service'
import { answerWebAgentRunReport } from './web-agent-run-answer-service'
import {
  createWebAgentRunDispatch,
  decideAgentDispatchSendBefore,
  getWebAgentRunDispatchOptions,
  readAgentDispatchIdempotencyKey,
} from './web-agent-run-dispatch-service'
import { readWebWorkItemArtifactStatuses } from './web-agent-run-artifact-service'
import { getWebTeamFactoryAnalytics, readFactoryAnalyticsPeriod } from './web-agent-run-analytics-service'
import { getWebTeamAgentRunHistory, readAgentRunHistoryRequest } from './web-agent-run-history-service'

/** Default number of runs in a Work Item history page. */
const defaultHistoryPageSize = 20

/** Default number of reports read for a Work Item's discussion. */
const defaultReportPageSize = 100

/**
 * Reads how long the Lambda invocation serving the request has left, from the context the Hono
 * Lambda adapter puts in the environment. The Bun development server has none.
 *
 * @param env - Hono environment of the request.
 * @returns Remaining milliseconds, or undefined outside Lambda.
 */
function readLambdaRemainingMilliseconds(env: unknown): number | undefined {
  if (typeof env !== 'object' || env === null || !('lambdaContext' in env)) return undefined
  const context: unknown = env.lambdaContext
  if (typeof context !== 'object' || context === null || !('getRemainingTimeInMillis' in context)) return undefined
  const read: unknown = context.getRemainingTimeInMillis
  if (typeof read !== 'function') return undefined
  const remaining: unknown = read.call(context)
  return typeof remaining === 'number' && Number.isFinite(remaining) ? remaining : undefined
}

/** HTTP status of each dispatch failure; the domain error carries only the code. */
const AGENT_DISPATCH_STATUS_BY_CODE = {
  InvalidAgentDispatch: 400,
  IdempotencyKeyRequired: 400,
  IdempotencyKeyReused: 409,
  IdempotencyKeyExpired: 409,
  AgentDispatchBlocked: 409,
  AgentDispatchRepositoryNotLinked: 409,
  AgentDispatchWorkItemChanged: 409,
  AgentDispatchFailed: 409,
  AgentDispatchConflict: 409,
  AgentDispatchGitHubRejected: 502,
  AgentDispatchGitHubUnavailable: 503,
} as const satisfies Record<AgentDispatchErrorCode, number>

/**
 * Answers the dispatch options of a Work Item whose Team the caller's Enterprise grants do not let
 * them read like a missing Work Item, as ADR 0147 requires; other failures keep their response.
 *
 * @param error - Thrown value.
 * @returns `TeamIssueNotFound` for an Enterprise permission refusal, or the error itself.
 */
function toDispatchOptionsNotFound(error: unknown): unknown {
  return error instanceof WorkspaceAccessError && error.status === 403 && error.code === 'WorkspacePermissionDenied'
    ? new ProjectDataError(404, 'TeamIssueNotFound', 'Issue was not found.')
    : error
}

/**
 * Converts Agent Run route failures to safe API responses.
 *
 * @param c - Request context.
 * @param error - Thrown value.
 * @returns Error response.
 */
function toAgentRunErrorResponse(c: Context, error: unknown): Response {
  if (error instanceof CognitoServiceError) return toCognitoDirectoryErrorResponse(c, error)
  if (error instanceof WorkspaceAccessError) return toWorkspaceAccessErrorResponse(c, error)
  // The shared mapper does not know these routes' own refusals, so it answers 403 here.
  if (
    error instanceof ProjectDataError &&
    (error.code === 'ProjectAgentPolicyForbidden' || error.code === WORK_ITEM_AGENT_COST_LIMIT_FORBIDDEN_CODE)
  ) {
    return c.json({ code: error.code, message: error.message }, 403)
  }
  // A save whose commit-time checks find the Work Item's Team or Project archived or gone (ADR 0149).
  // The shared mapper answers those without a code, which leaves them indistinguishable from a Work Item
  // the caller may no longer see, so the Web could only tell the manager to reload, which never helps.
  // The generic message of the shared mapper is kept; only the stable code is added.
  if (
    error instanceof ProjectDataError && error.status === 404 &&
    (error.code === 'TeamNotFound' || error.code === 'ProjectNotFound')
  ) {
    return c.json({
      code: error.code,
      message: error.code === 'TeamNotFound' ? 'Team was not found.' : 'Project was not found.',
    }, 404)
  }
  if (error instanceof ProjectDataError || isTeamIssueNotFoundError(error)) return toProjectDataErrorResponse(c, error)
  // An answer saves a comment, whose authorization and condition failures keep their 403 or 409.
  if (error instanceof CollaborationError) return toCollaborationErrorResponse(c, error)
  if (error instanceof AgentDispatchError) {
    const status = AGENT_DISPATCH_STATUS_BY_CODE[error.code]
    if (status >= 500) console.error(error)
    return c.json({
      code: error.code,
      message: error.message,
      ...(error.blockedReason === undefined ? {} : { blockedReason: error.blockedReason }),
    }, status)
  }
  if (!(error instanceof AgentRunError)) {
    console.error(error)
    return c.json({ code: 'AgentRunsUnavailable', message: 'Agent Runs are unavailable.' }, 502)
  }
  if (error.status >= 500) console.error(error)
  const status = error.status === 400 || error.status === 403 || error.status === 404 ||
    error.status === 409 || error.status === 429 || error.status === 503
    ? error.status
    : 502
  return c.json({ code: error.reason ?? error.category, message: error.message }, status)
}

/**
 * Reads an optional page size.
 *
 * @param value - Raw query value.
 * @param defaultLimit - Size used when the query omits it.
 * @returns Page size.
 */
function readHistoryLimit(value: string | undefined, defaultLimit = defaultHistoryPageSize): number {
  if (value === undefined) return defaultLimit
  const limit = Number(value)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new AgentRunError('validation_failed', 'limit must be an integer from 1 to 100.', { pointer: '/limit' })
  }
  return limit
}

/**
 * Reads and trims the Team and Project identifiers of a Project agent policy route.
 *
 * @param c - Request context.
 * @returns The route identifiers.
 * @throws AgentRunError when either identifier is missing.
 */
function readProjectAgentPolicyRoute(c: Context): {
  /** Team that owns the Project. */
  teamId: string
  /** Project whose agent policy the request names. */
  projectId: string
} {
  const teamId = c.req.param('teamId')?.trim()
  const projectId = c.req.param('projectId')?.trim()
  if (!teamId || !projectId) {
    throw new AgentRunError('validation_failed', 'Team ID and Project ID are required.', { pointer: '/projectId' })
  }
  return { teamId, projectId }
}

/**
 * Registers the Web application's Agent Run routes.
 *
 * @param routeApp - Hono application that receives the routes.
 */
export function registerAgentRunRoutes(routeApp: Hono): void {
  routeApp.get('/api/teams/:teamId/work-items/:workItemId/agent-runs', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      return c.json(await listWebWorkItemAgentRuns(
        principal,
        c.req.param('teamId'),
        c.req.param('workItemId'),
        readHistoryLimit(c.req.query('limit')),
      ))
    } catch (error) {
      return toAgentRunErrorResponse(c, error)
    }
  })

  routeApp.get('/api/teams/:teamId/work-items/:workItemId/agent-runs/dispatch-options', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      c.header('Cache-Control', 'private, no-store')
      return c.json(await getWebAgentRunDispatchOptions(principal, c.req.param('teamId'), c.req.param('workItemId')))
    } catch (error) {
      return toAgentRunErrorResponse(c, toDispatchOptionsNotFound(error))
    }
  })

  routeApp.post('/api/teams/:teamId/work-items/:workItemId/agent-runs/dispatches', async (c) => {
    // Measured first, so authentication and parsing count against the time left to send.
    const sendBefore = decideAgentDispatchSendBefore(Date.now(), readLambdaRemainingMilliseconds(c.env))
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const idempotencyKey = readAgentDispatchIdempotencyKey(c.req.header('Idempotency-Key'))
      const body = await readJson(c.req)
      return c.json(await createWebAgentRunDispatch(
        principal,
        c.req.param('teamId'),
        c.req.param('workItemId'),
        body,
        idempotencyKey,
        createRequestMutationContext(c, principal.directoryId, principal.actorId, principal.userKey, body, idempotencyKey),
        sendBefore,
      ), 201)
    } catch (error) {
      return toAgentRunErrorResponse(c, error)
    }
  })

  routeApp.get('/api/teams/:teamId/work-items/:workItemId/agent-run-reports', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      return c.json(await listWebWorkItemAgentRunReports(
        principal,
        c.req.param('teamId'),
        c.req.param('workItemId'),
        readHistoryLimit(c.req.query('limit'), defaultReportPageSize),
      ))
    } catch (error) {
      return toAgentRunErrorResponse(c, error)
    }
  })

  routeApp.get('/api/teams/:teamId/work-items/:workItemId/artifact-statuses', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      return c.json(await readWebWorkItemArtifactStatuses(principal, c.req.param('teamId'), c.req.param('workItemId')))
    } catch (error) {
      return toAgentRunErrorResponse(c, error)
    }
  })

  routeApp.get('/api/teams/:teamId/work-items/:workItemId/agent-cost-limit', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      return c.json(await getWebWorkItemAgentCostLimit(
        principal, c.req.param('teamId'), c.req.param('workItemId'), c.req.header('X-Correlation-Id')?.trim() || undefined,
      ))
    } catch (error) {
      return toAgentRunErrorResponse(c, error)
    }
  })

  routeApp.put('/api/teams/:teamId/work-items/:workItemId/agent-cost-limit', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const body = await readJson(c.req)
      return c.json(await updateWebWorkItemAgentCostLimit(
        principal,
        c.req.param('teamId'),
        c.req.param('workItemId'),
        body,
        createRequestMutationContext(c, principal.directoryId, principal.actorId, principal.userKey, body),
      ))
    } catch (error) {
      return toAgentRunErrorResponse(c, error)
    }
  })

  routeApp.get('/api/teams/:teamId/agent-runs', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const continuation = c.req.query('continuation')
      return c.json(await listWebTeamAgentRunBoard(
        principal,
        c.req.param('teamId'),
        c.req.header('X-Correlation-Id')?.trim() || undefined,
        continuation === undefined ? undefined : readFactoryBoardContinuation(continuation, principal, c.req.param('teamId')),
      ))
    } catch (error) {
      return toAgentRunErrorResponse(c, error)
    }
  })

  routeApp.get('/api/teams/:teamId/agent-runs/analytics', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const period = readFactoryAnalyticsPeriod(c.req.query('from'), c.req.query('to'), c.req.query('compareFieldId'))
      return c.json(await getWebTeamFactoryAnalytics(principal, c.req.param('teamId'), period))
    } catch (error) {
      return toAgentRunErrorResponse(c, error)
    }
  })

  routeApp.post('/api/teams/:teamId/work-items/:workItemId/agent-runs/:runId/reports/:sequence/answer', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const runId = readAgentRunId(c.req.param('runId'), '/runId')
      const sequence = Number(c.req.param('sequence'))
      if (!/^[1-9]\d{0,5}$/u.test(c.req.param('sequence'))) {
        throw new AgentRunError('validation_failed', 'sequence must be a positive integer.', { pointer: '/sequence' })
      }
      const body = readAnswerAgentRunReportRequest(await readJson(c.req))
      const teamId = c.req.param('teamId')
      const workItemId = c.req.param('workItemId')
      return c.json(await answerWebAgentRunReport(
        principal,
        teamId,
        workItemId,
        { runId, sequence },
        body,
        createRequestMutationContext(c, principal.directoryId, principal.actorId, principal.userKey, { runId, sequence, body }),
      ), 201)
    } catch (error) {
      return toAgentRunErrorResponse(c, error)
    }
  })

  routeApp.get('/api/teams/:teamId/agent-runs/history', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const request = readAgentRunHistoryRequest({
        from: c.req.query('from'),
        to: c.req.query('to'),
        outcome: c.req.query('outcome'),
        assigneeUserId: c.req.query('assigneeUserId'),
        runtime: c.req.query('runtime'),
        projectId: c.req.query('projectId'),
      })
      c.header('Cache-Control', 'private, no-store')
      return c.json(await getWebTeamAgentRunHistory(principal, c.req.param('teamId'), request))
    } catch (error) {
      return toAgentRunErrorResponse(c, error)
    }
  })

  routeApp.post('/api/teams/:teamId/agent-runs/:runId/release', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const runId = readAgentRunId(c.req.param('runId'), '/runId')
      return c.json(await releaseWebAgentRun(
        principal,
        c.req.param('teamId'),
        runId,
        createRequestMutationContext(c, principal.directoryId, principal.actorId, principal.userKey, { runId }),
      ))
    } catch (error) {
      return toAgentRunErrorResponse(c, error)
    }
  })

  routeApp.get('/api/teams/:teamId/agent-settings', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      return c.json(await getWebAgentSettings(principal, c.req.param('teamId')))
    } catch (error) {
      return toAgentRunErrorResponse(c, error)
    }
  })

  routeApp.get('/api/workspace/agent-defaults', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      return c.json(await getWebWorkspaceAgentDefaults(principal))
    } catch (error) {
      return toAgentRunErrorResponse(c, error)
    }
  })

  routeApp.put('/api/workspace/agent-defaults', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const body = await readJson(c.req)
      return c.json(await updateWebWorkspaceAgentDefaults(
        principal,
        body,
        createRequestMutationContext(c, principal.directoryId, principal.actorId, principal.userKey, body),
      ))
    } catch (error) {
      return toAgentRunErrorResponse(c, error)
    }
  })

  routeApp.get('/api/teams/:teamId/projects/:projectId/agent-policy', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const { teamId, projectId } = readProjectAgentPolicyRoute(c)
      return c.json(await getWebProjectAgentPolicy(principal, teamId, projectId))
    } catch (error) {
      return toAgentRunErrorResponse(c, error)
    }
  })

  routeApp.put('/api/teams/:teamId/projects/:projectId/agent-policy', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const { teamId, projectId } = readProjectAgentPolicyRoute(c)
      const body = await readJson(c.req)
      return c.json(await updateWebProjectAgentPolicy(
        principal,
        teamId,
        projectId,
        body,
        createRequestMutationContext(c, principal.directoryId, principal.actorId, principal.userKey, body),
      ))
    } catch (error) {
      return toAgentRunErrorResponse(c, error)
    }
  })

  routeApp.put('/api/teams/:teamId/agent-settings', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const body = await readJson(c.req)
      return c.json(await updateWebAgentSettings(
        principal,
        c.req.param('teamId'),
        body,
        createRequestMutationContext(c, principal.directoryId, principal.actorId, principal.userKey, body),
      ))
    } catch (error) {
      return toAgentRunErrorResponse(c, error)
    }
  })
}
