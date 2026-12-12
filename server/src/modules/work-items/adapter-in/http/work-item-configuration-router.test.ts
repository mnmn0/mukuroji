import { describe, expect, test } from 'bun:test'
import type {
  ResolvedWorkItemConfiguration,
  WorkItemConfiguration,
} from '@mukuroji/contracts'
import {
  DEFAULT_WORK_ITEM_CONFIGURATION,
  validateWorkItemConfiguration,
  type WorkItemConfigurationClient,
} from '../../work-item-configuration'
import {
  createWorkItemConfigurationRouter,
  type WorkItemConfigurationRouterDependencies,
} from './work-item-configuration-router'
import { createMutationAuditContext } from '../../../audit'

const principal = { directoryId: 'workspace-1' }

const workspaceConfiguration: WorkItemConfiguration = {
  ...structuredClone(DEFAULT_WORK_ITEM_CONFIGURATION),
  scopeId: principal.directoryId,
  revision: 3,
}

const teamConfiguration: WorkItemConfiguration = {
  ...structuredClone(DEFAULT_WORK_ITEM_CONFIGURATION),
  scopeType: 'team',
  scopeId: 'team-1',
  revision: 3,
}

const resolvedConfiguration: ResolvedWorkItemConfiguration = {
  configuration: workspaceConfiguration,
}

/** Represents an unused client operation in this router-focused test fixture. */
const unsupportedOperation = async () => {
  throw new Error('This client operation is outside the router test scope.')
}

/** Builds router dependencies and records the operations invoked by each request.
 *
 * @param overrides Dependency overrides for an individual test.
 * @returns The recorded calls and configured test router.
 */
function createDependencies(
  overrides: Partial<WorkItemConfigurationRouterDependencies<typeof principal>> = {},
) {
  const calls: Array<{ operation: string; value: unknown }> = []
  const requestClient = {
    async getWorkspaceConfiguration(workspaceId: string) {
      calls.push({ operation: 'getWorkspaceConfiguration', value: workspaceId })
      return resolvedConfiguration
    },
    async saveWorkspaceConfiguration(
      workspaceId: string,
      value: WorkItemConfiguration,
      usageCheck: () => Promise<void>,
    ) {
      calls.push({ operation: 'saveWorkspaceConfiguration', value: { workspaceId, value } })
      await usageCheck()
      return resolvedConfiguration
    },
    async getTeamConfiguration(workspaceId: string, teamId: string) {
      calls.push({ operation: 'getTeamConfiguration', value: { workspaceId, teamId } })
      return resolvedConfiguration
    },
    async saveTeamConfiguration(
      workspaceId: string,
      teamId: string,
      value: WorkItemConfiguration,
      usageCheck: () => Promise<void>,
    ) {
      calls.push({ operation: 'saveTeamConfiguration', value: { workspaceId, teamId, value } })
      await usageCheck()
      return resolvedConfiguration
    },
    listRelations: unsupportedOperation,
    listRelationGraph: unsupportedOperation,
    createRelation: unsupportedOperation,
    deleteRelation: unsupportedOperation,
    replaceParent: unsupportedOperation,
  } satisfies WorkItemConfigurationClient
  const dependencies: WorkItemConfigurationRouterDependencies<typeof principal> = {
    getWorkItemConfigurations: () => requestClient,
    readBearerAccessToken: (context) =>
      context.req.header('Authorization')?.replace(/^Bearer /u, ''),
    async authenticate(accessToken, context) {
      calls.push({ operation: 'authenticate', value: { accessToken, context } })
      return principal
    },
    createAuditContext(context, value, body) {
      return createMutationAuditContext({
        workspaceId: value.directoryId,
        actor: { id: 'router-test-actor', kind: 'user' },
        idempotencyKey: 'router-test-idempotency',
        request: { method: context.req.method, path: context.req.path, body },
        source: { kind: 'api', method: context.req.method, route: context.req.path },
      })
    },
    requireWorkspaceAdministration(value) {
      calls.push({ operation: 'requireWorkspaceAdministration', value })
    },
    requireWorkspaceBusinessWrite(value) {
      calls.push({ operation: 'requireWorkspaceBusinessWrite', value })
    },
    async requireTeamPermission(value, teamId, minimum) {
      calls.push({ operation: 'requireTeamPermission', value: { value, teamId, minimum } })
    },
    async requireTeamConfigurationAdministration(value, teamId) {
      calls.push({ operation: 'requireTeamConfigurationAdministration', value: { value, teamId } })
    },
    async canAdministerTeamConfiguration(value, teamId) {
      calls.push({ operation: 'canAdministerTeamConfiguration', value: { value, teamId } })
      return true
    },
    readJson: async (request) => await request.json(),
    validateConfiguration(value, expectedScope) {
      calls.push({ operation: 'validateConfiguration', value: { value, expectedScope } })
      return validateWorkItemConfiguration(value, expectedScope)
    },
    async validateReferences(workspaceId, value, teamId) {
      calls.push({ operation: 'validateReferences', value: { workspaceId, value, teamId } })
    },
    async validateUsage(workspaceId, value, teamId) {
      calls.push({ operation: 'validateUsage', value: { workspaceId, value, teamId } })
    },
    mapError: (context) => context.json({ code: 'mapped' }, 503),
    ...overrides,
  }

  return { calls, router: createWorkItemConfigurationRouter(dependencies) }
}

describe('work item configuration router', () => {
  test('authenticates and forwards workspace configuration reads and writes', async () => {
    const { calls, router } = createDependencies()
    const readResponse = await router.request('/api/work-item-configuration', {
      headers: { Authorization: 'Bearer workspace-token' },
    })
    const writeResponse = await router.request('/api/work-item-configuration', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer workspace-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(workspaceConfiguration),
    })

    expect(readResponse.status).toBe(200)
    expect(writeResponse.status).toBe(200)
    expect(calls.find(({ operation }) => operation === 'getWorkspaceConfiguration')?.value)
      .toBe('workspace-1')
    expect(calls.find(({ operation }) => operation === 'saveWorkspaceConfiguration')?.value)
      .toMatchObject({ workspaceId: 'workspace-1', value: { scopeType: 'workspace', scopeId: 'workspace-1' } })
    expect(calls.map(({ operation }) => operation)).toEqual([
      'authenticate',
      'getWorkspaceConfiguration',
      'authenticate',
      'requireWorkspaceAdministration',
      'validateConfiguration',
      'saveWorkspaceConfiguration',
      'validateReferences',
      'validateUsage',
    ])
  })

  test('enforces Team permissions and forwards Team-scoped configuration', async () => {
    const { calls, router } = createDependencies()
    const readResponse = await router.request('/api/teams/team-1/work-item-configuration', {
      headers: { Authorization: 'Bearer workspace-token' },
    })
    const writeResponse = await router.request('/api/teams/team-1/work-item-configuration', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer workspace-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(teamConfiguration),
    })

    expect(readResponse.status).toBe(200)
    expect(await readResponse.json()).toMatchObject({ canManage: true })
    expect(writeResponse.status).toBe(200)
    expect(await writeResponse.json()).toMatchObject({ canManage: true })
    expect(calls.find(({ operation }) => operation === 'getTeamConfiguration')?.value).toEqual({
      workspaceId: 'workspace-1',
      teamId: 'team-1',
    })
    expect(calls.find(({ operation }) => operation === 'requireTeamPermission')?.value)
      .toMatchObject({ teamId: 'team-1', minimum: 'viewer' })
    expect(calls.find(({ operation }) => operation === 'requireTeamConfigurationAdministration')?.value)
      .toMatchObject({ teamId: 'team-1' })
    expect(calls.find(({ operation }) => operation === 'saveTeamConfiguration')?.value)
      .toMatchObject({ workspaceId: 'workspace-1', teamId: 'team-1', value: { scopeType: 'team', scopeId: 'team-1' } })
    expect(calls.find(({ operation }) => operation === 'validateReferences')?.value)
      .toMatchObject({ workspaceId: 'workspace-1', teamId: 'team-1' })
    expect(calls.find(({ operation }) => operation === 'validateUsage')?.value)
      .toMatchObject({ workspaceId: 'workspace-1', teamId: 'team-1' })
    expect(calls.map(({ operation }) => operation)).toEqual([
      'authenticate',
      'requireTeamPermission',
      'getTeamConfiguration',
      'canAdministerTeamConfiguration',
      'authenticate',
      'requireWorkspaceBusinessWrite',
      'requireTeamConfigurationAdministration',
      'validateConfiguration',
      'saveTeamConfiguration',
      'validateReferences',
      'validateUsage',
    ])
  })

  test('reports a Team configuration the caller cannot change as not manageable', async () => {
    const { router } = createDependencies({
      async canAdministerTeamConfiguration() {
        return false
      },
    })
    const response = await router.request('/api/teams/team-1/work-item-configuration', {
      headers: { Authorization: 'Bearer workspace-token' },
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ canManage: false })
  })

  test('normalizes the configuration scope to the request path', async () => {
    const { calls, router } = createDependencies()
    const response = await router.request('/api/work-item-configuration', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer workspace-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...teamConfiguration,
        scopeId: 'other-workspace',
      }),
    })

    expect(response.status).toBe(200)
    expect(calls.find(({ operation }) => operation === 'validateConfiguration')?.value)
      .toMatchObject({
        value: { scopeType: 'workspace', scopeId: 'workspace-1' },
        expectedScope: { scopeType: 'workspace', scopeId: 'workspace-1' },
      })
    expect(calls.map(({ operation }) => operation)).toEqual([
      'authenticate',
      'requireWorkspaceAdministration',
      'validateConfiguration',
      'saveWorkspaceConfiguration',
      'validateReferences',
      'validateUsage',
    ])
  })

  test('returns the stable missing-bearer response before authentication', async () => {
    const { calls, router } = createDependencies()
    const response = await router.request('/api/work-item-configuration')

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ message: 'Bearer token is required.' })
    expect(calls).toEqual([])
  })

  test('maps authentication and client failures at the configuration boundary', async () => {
    const failure = new Error('configuration unavailable')
    const { calls, router } = createDependencies({
      async authenticate() {
        throw failure
      },
      mapError: (context, error) => {
        expect(error).toBe(failure)
        return context.json({ code: 'WorkItemConfigurationUnavailable' }, 503)
      },
    })

    const response = await router.request('/api/work-item-configuration', {
      headers: { Authorization: 'Bearer workspace-token' },
    })

    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ code: 'WorkItemConfigurationUnavailable' })
    expect(calls.map(({ operation }) => operation)).toEqual([])
  })
})
