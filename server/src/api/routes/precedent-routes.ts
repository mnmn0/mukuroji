import type { Context, Hono } from 'hono'
import { parsePrecedentSearchRequest } from '@mukuroji/contracts'
import { CognitoServiceError } from '../../modules/authentication'
import { readProjectPrecedent, searchPrecedents } from '../../modules/precedent-search'
import { readBearerAccessToken, readJson, toAuthErrorResponse } from '../shared/http'
import { requireWorkspaceBusinessRead, toProjectDataErrorResponse } from '../shared/project-access'
import { authenticateWorkspacePrincipal } from '../shared/request-authorization'
import { createPrecedentSearchReader } from './precedent-search-reader'
import { createProjectPrecedentReader } from './project-precedent-reader'

/**
 * Registers the precedent search endpoint (ADR 0136).
 *
 * @param routeApp - Hono app the routes are added to.
 */
export function registerPrecedentRoutes(routeApp: Hono): void {
  /** Finds closed Projects close to a question, limited to what the caller can read. */
  routeApp.post('/api/precedents/search', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessRead(principal)
      let question: string
      try {
        question = parsePrecedentSearchRequest(await readJson<unknown>(c.req)).question
      } catch (error) {
        if (error instanceof TypeError) return c.json({ code: 'InvalidPrecedentSearch', message: error.message }, 400)
        throw error
      }
      return c.json(await searchPrecedents(createPrecedentSearchReader(principal), question))
    } catch (error) {
      return toPrecedentErrorResponse(c, error)
    }
  })

  /** Rebuilds a past Project's procedure from its records, limited to what the caller can read (#865). */
  routeApp.get('/api/teams/:teamId/projects/:projectId/precedent', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) return c.json({ message: 'Bearer token is required.' }, 401)
    try {
      const teamId = c.req.param('teamId').trim()
      const projectId = c.req.param('projectId').trim()
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessRead(principal)
      return c.json(await readProjectPrecedent(createProjectPrecedentReader(principal, teamId, projectId), { teamId, projectId }))
    } catch (error) {
      return toPrecedentErrorResponse(c, error)
    }
  })
}

/**
 * Maps a failure of a precedent route to its response. An expired, revoked, or invalid token
 * answers 401 like the other authenticated routes, so the Web session guard can sign in again.
 *
 * @param c - Request context.
 * @param error - Failure.
 * @returns The error response.
 */
export function toPrecedentErrorResponse(c: Context, error: unknown) {
  if (error instanceof CognitoServiceError) return toAuthErrorResponse(c, error)
  return toProjectDataErrorResponse(c, error)
}

