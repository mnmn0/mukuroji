import { describe, expect, test } from 'bun:test'
import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb'
import type { UpdateProjectAgentPolicyRequest } from '@mukuroji/contracts'
import {
  DynamoDbAgentRunStore,
  projectAgentPolicyRecordKey,
  type AgentRunDocumentClient,
} from './adapter-out/dynamodb/agent-run-store'
import { InMemoryAgentRunStore } from './adapter-out/in-memory/agent-run-store'
import {
  createDefaultProjectAgentPolicy,
  createSavedProjectAgentPolicy,
  isSameProjectAgentPolicySave,
} from './domain/project-agent-policy'

const now = new Date('2026-12-03T00:00:00.000Z')

/**
 * Captures commands and returns queued responses.
 *
 * @param responses - Responses returned in order; a function may throw instead.
 * @returns Fake client and the captured commands.
 */
function createClient(responses: Array<Awaited<ReturnType<AgentRunDocumentClient['send']>> | (() => never)> = []) {
  const commands: Parameters<AgentRunDocumentClient['send']>[0][] = []
  const client: AgentRunDocumentClient = {
    /**
     * Records the command and answers with the next queued response.
     *
     * @param command - Command the store sends.
     * @returns The queued response, or an empty response.
     */
    async send(command) {
      commands.push(command)
      const next = responses.shift()
      if (typeof next === 'function') return next()
      return next ?? {}
    },
  }
  return { client, commands }
}

/**
 * Simulates a transaction cancelled by the leading condition checks.
 *
 * @returns Never; always throws.
 */
function cancelled(): never {
  throw Object.assign(new Error('cancelled'), {
    name: 'TransactionCanceledException',
    CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
  })
}

describe('Project agent policy domain', () => {
  test('defaults to revision 0 with every runtime allowed', () => {
    expect(createDefaultProjectAgentPolicy('core', 'refero')).toEqual({
      schemaVersion: 1, teamId: 'core', projectId: 'refero', revision: 0, allowedRuntimes: [],
    })
  })

  test('raises the revision and records the actor on a save', () => {
    const saved = createSavedProjectAgentPolicy(
      'core', 'refero', { expectedRevision: 2, allowedRuntimes: ['codex', 'claude-code'] }, 'pm@example.com', now,
    )
    expect(saved).toEqual({
      schemaVersion: 1, teamId: 'core', projectId: 'refero', revision: 3,
      allowedRuntimes: ['codex', 'claude-code'],
      updatedAt: now.toISOString(), updatedBy: 'pm@example.com',
    })
  })

  test('recognizes only the same save, so a replayed key cannot change the values', () => {
    const update: UpdateProjectAgentPolicyRequest = { expectedRevision: 0, allowedRuntimes: ['codex'] }
    const saved = createSavedProjectAgentPolicy('core', 'refero', update, 'pm@example.com', now)
    expect(isSameProjectAgentPolicySave(saved, update)).toBe(true)
    expect(isSameProjectAgentPolicySave(saved, { expectedRevision: 1, allowedRuntimes: ['codex'] })).toBe(false)
    expect(isSameProjectAgentPolicySave(saved, { expectedRevision: 0, allowedRuntimes: ['kiro'] })).toBe(false)
    expect(isSameProjectAgentPolicySave(saved, { expectedRevision: 0, allowedRuntimes: ['codex', 'kiro'] })).toBe(false)
  })
})

describe('in-memory Project agent policy store', () => {
  test('saves with revision CAS, replays the same key, and lists the Team policies', async () => {
    const store = new InMemoryAgentRunStore()
    expect(await store.getProjectAgentPolicy('workspace-1', 'core', 'refero'))
      .toMatchObject({ revision: 0, allowedRuntimes: [] })
    const update: UpdateProjectAgentPolicyRequest = { expectedRevision: 0, allowedRuntimes: ['codex'] }
    const saved = await store.saveProjectAgentPolicy('workspace-1', 'core', 'refero', update, 'pm@example.com', now, 'key-1')
    expect(saved).toMatchObject({ revision: 1, allowedRuntimes: ['codex'] })
    expect(await store.getProjectAgentPolicy('workspace-1', 'core', 'refero')).toEqual(saved)

    // A retry with the same key replays the committed save instead of failing its revision check.
    expect(await store.saveProjectAgentPolicy('workspace-1', 'core', 'refero', update, 'pm@example.com', now, 'key-1'))
      .toEqual(saved)
    // The same key for other values, or for another Project, is a conflict.
    await expect(store.saveProjectAgentPolicy(
      'workspace-1', 'core', 'refero', { expectedRevision: 0, allowedRuntimes: ['kiro'] }, 'pm@example.com', now, 'key-1',
    )).rejects.toThrow('already used for a different Project agent policy save')
    await expect(store.saveProjectAgentPolicy('workspace-1', 'core', 'other', update, 'pm@example.com', now, 'key-1'))
      .rejects.toThrow('already used for a different Project agent policy save')
    // A stale revision is a conflict that names the field to reload.
    await expect(store.saveProjectAgentPolicy('workspace-1', 'core', 'refero', update, 'pm@example.com', now, 'key-2'))
      .rejects.toMatchObject({ category: 'conflict', pointer: '/expectedRevision' })

    await store.saveProjectAgentPolicy(
      'workspace-1', 'core', 'other', { expectedRevision: 0, allowedRuntimes: ['claude-code'] }, 'pm@example.com', now, 'key-3',
    )
    expect((await store.listProjectAgentPolicies('workspace-1', 'core')).map((policy) => policy.projectId))
      .toEqual(['other', 'refero'])
    // Another Team of the same Workspace keeps its own policies.
    expect(await store.listProjectAgentPolicies('workspace-1', 'platform')).toEqual([])
  })

  test('fails a run transaction whose policy revision check no longer holds', async () => {
    const store = new InMemoryAgentRunStore()
    const check = store.createProjectAgentPolicyRevisionCheck('workspace-1', 'core', 'refero', 0)
    // The unsaved policy still satisfies revision 0.
    expect(() => store.applyTransactItems([check])).not.toThrow()
    await store.saveProjectAgentPolicy(
      'workspace-1', 'core', 'refero', { expectedRevision: 0, allowedRuntimes: ['codex'] }, 'pm@example.com', now, 'key-1',
    )
    expect(() => store.applyTransactItems([check])).toThrow()
    expect(() => store.applyTransactItems([
      store.createProjectAgentPolicyRevisionCheck('workspace-1', 'core', 'refero', 1),
    ])).not.toThrow()
  })
})

describe('DynamoDB Project agent policy store', () => {
  test('reads the default for a Project that never saved a policy', async () => {
    const empty = createClient([{}])
    expect(await new DynamoDbAgentRunStore(empty.client, 'AgentRuns').getProjectAgentPolicy('workspace-1', 'core', 'refero'))
      .toEqual({ schemaVersion: 1, teamId: 'core', projectId: 'refero', revision: 0, allowedRuntimes: [] })
    expect(empty.commands[0]?.input).toMatchObject({
      Key: { directoryTeamId: 'workspace-1#team#core', recordKey: 'project-agent-policy#refero' },
      ConsistentRead: true,
    })
    expect(projectAgentPolicyRecordKey('refero')).toBe('project-agent-policy#refero')
  })

  test('reads a saved policy in contract runtime order and fails closed on a corrupt row', async () => {
    const stored = {
      directoryTeamId: 'workspace-1#team#core', recordKey: 'project-agent-policy#refero',
      entityType: 'project-agent-policy', workspaceId: 'workspace-1', schemaVersion: 1,
      teamId: 'core', projectId: 'refero', revision: 2, allowedRuntimes: ['codex', 'claude-code'],
      updatedAt: now.toISOString(), updatedBy: 'pm@example.com',
    }
    const client = createClient([{ Item: stored }])
    expect(await new DynamoDbAgentRunStore(client.client, 'AgentRuns').getProjectAgentPolicy('workspace-1', 'core', 'refero'))
      .toEqual({
        schemaVersion: 1, teamId: 'core', projectId: 'refero', revision: 2,
        allowedRuntimes: ['claude-code', 'codex'], updatedAt: now.toISOString(), updatedBy: 'pm@example.com',
      })
    for (const corrupt of [
      { entityType: 'agent-settings' },
      { schemaVersion: 2 },
      { workspaceId: 'workspace-2' },
      { teamId: 'other' },
      { projectId: 'secret' },
      { revision: 0 },
      { allowedRuntimes: null },
      { allowedRuntimes: ['cursor'] },
      { allowedRuntimes: ['codex', 'codex'] },
    ]) {
      const corruptClient = createClient([{ Item: { ...stored, ...corrupt } }])
      await expect(new DynamoDbAgentRunStore(corruptClient.client, 'AgentRuns')
        .getProjectAgentPolicy('workspace-1', 'core', 'refero'))
        .rejects.toMatchObject({ category: 'temporarily_unavailable' })
    }
  })

  test('lists every page of the Team policies', async () => {
    const row = (projectId: string) => ({
      directoryTeamId: 'workspace-1#team#core', recordKey: projectAgentPolicyRecordKey(projectId),
      entityType: 'project-agent-policy', workspaceId: 'workspace-1', schemaVersion: 1,
      teamId: 'core', projectId, revision: 1, allowedRuntimes: ['codex'],
      updatedAt: now.toISOString(), updatedBy: 'pm@example.com',
    })
    const paged = createClient([
      { Items: [row('alpha')], LastEvaluatedKey: { recordKey: 'project-agent-policy#alpha' } },
      { Items: [row('beta')] },
    ])
    expect((await new DynamoDbAgentRunStore(paged.client, 'AgentRuns').listProjectAgentPolicies('workspace-1', 'core'))
      .map((policy) => policy.projectId)).toEqual(['alpha', 'beta'])
    expect(paged.commands[0]?.input).toMatchObject({
      ExpressionAttributeValues: { ':partition': 'workspace-1#team#core', ':prefix': 'project-agent-policy#' },
      ConsistentRead: true,
    })
    expect(paged.commands[1]?.input).toMatchObject({ ExclusiveStartKey: { recordKey: 'project-agent-policy#alpha' } })
  })

  test('fails closed when a listed policy row sits under another Project key', async () => {
    const moved = createClient([{
      Items: [{
        directoryTeamId: 'workspace-1#team#core', recordKey: projectAgentPolicyRecordKey('alpha'),
        entityType: 'project-agent-policy', workspaceId: 'workspace-1', schemaVersion: 1,
        teamId: 'core', projectId: 'beta', revision: 1, allowedRuntimes: ['codex'],
        updatedAt: now.toISOString(), updatedBy: 'pm@example.com',
      }],
    }])
    await expect(new DynamoDbAgentRunStore(moved.client, 'AgentRuns').listProjectAgentPolicies('workspace-1', 'core'))
      .rejects.toMatchObject({ category: 'temporarily_unavailable' })
  })

  test('saves with revision CAS and a receipt, and replays only the same save', async () => {
    const update: UpdateProjectAgentPolicyRequest = { expectedRevision: 0, allowedRuntimes: ['codex'] }
    const first = createClient([{}])
    const saved = await new DynamoDbAgentRunStore(first.client, 'AgentRuns')
      .saveProjectAgentPolicy('workspace-1', 'core', 'refero', update, 'pm@example.com', now, 'key-1', [])
    expect(saved).toMatchObject({ revision: 1, allowedRuntimes: ['codex'], updatedBy: 'pm@example.com' })
    const command = first.commands[0]
    if (!(command instanceof TransactWriteCommand)) throw new Error('The save must be a transaction.')
    expect(command.input).toMatchObject({ TransactItems: [
      { Put: {
        Item: { recordKey: 'project-agent-policy#refero', entityType: 'project-agent-policy', revision: 1 },
        ConditionExpression: 'attribute_not_exists(recordKey)',
      } },
      { Put: {
        Item: { recordKey: 'project-agent-policy-mutation#key-1', entityType: 'project-agent-policy-mutation' },
        ConditionExpression: 'attribute_not_exists(recordKey)',
      } },
    ] })
    const receipt = command.input.TransactItems?.[1]?.Put?.Item

    const replay = createClient([cancelled, { Item: receipt }])
    expect(await new DynamoDbAgentRunStore(replay.client, 'AgentRuns')
      .saveProjectAgentPolicy('workspace-1', 'core', 'refero', update, 'pm@example.com', now, 'key-1', []))
      .toEqual(saved)
    expect(replay.commands[1]?.input).toMatchObject({
      Key: { recordKey: 'project-agent-policy-mutation#key-1' }, ConsistentRead: true,
    })
    const otherProject = createClient([cancelled, { Item: receipt }])
    await expect(new DynamoDbAgentRunStore(otherProject.client, 'AgentRuns')
      .saveProjectAgentPolicy('workspace-1', 'core', 'secret', update, 'pm@example.com', now, 'key-1', []))
      .rejects.toThrow('already used for a different Project agent policy save')
    const lostUpdate = createClient([cancelled, {}])
    await expect(new DynamoDbAgentRunStore(lostUpdate.client, 'AgentRuns')
      .saveProjectAgentPolicy('workspace-1', 'core', 'refero', update, 'pm@example.com', now, 'key-2', []))
      .rejects.toMatchObject({ category: 'conflict', pointer: '/expectedRevision' })

    const authorizationCheck = { ConditionCheck: {
      TableName: 'Members',
      Key: { pk: 'member' },
      ConditionExpression: 'attribute_exists(pk)',
    } }
    const accessChanged = createClient([() => {
      throw Object.assign(new Error('cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
      })
    }])
    // A lost membership is a conflict the caller can reload from, not a storage failure.
    await expect(new DynamoDbAgentRunStore(accessChanged.client, 'AgentRuns')
      .saveProjectAgentPolicy('workspace-1', 'core', 'refero', update, 'pm@example.com', now, 'key-4', [authorizationCheck]))
      .rejects.toMatchObject({ category: 'conflict', message: expect.stringContaining('access to this Project changed') })

    const next = createClient([{}])
    await new DynamoDbAgentRunStore(next.client, 'AgentRuns').saveProjectAgentPolicy(
      'workspace-1', 'core', 'refero', { expectedRevision: 1, allowedRuntimes: [] }, 'pm@example.com', now, 'key-3',
      [{ ConditionCheck: {
        TableName: 'AgentRuns',
        Key: { directoryTeamId: 'workspace-1#team#core', recordKey: 'audit' },
        ConditionExpression: 'attribute_not_exists(recordKey)',
      } }],
    )
    expect(next.commands[0]?.input).toMatchObject({ TransactItems: [
      { Put: {
        ConditionExpression: '#revision = :expectedRevision',
        ExpressionAttributeValues: { ':expectedRevision': 1 },
      } },
      { Put: { Item: { recordKey: 'project-agent-policy-mutation#key-3' } } },
      // The caller's authorization fence and audit event commit with the policy.
      { ConditionCheck: { Key: { recordKey: 'audit' } } },
    ] })
  })

  test('fences a run transaction on the policy revision the run was authorized against', () => {
    const store = new DynamoDbAgentRunStore(createClient().client, 'AgentRuns')
    expect(store.createProjectAgentPolicyRevisionCheck('workspace-1', 'core', 'refero', 0)).toMatchObject({
      ConditionCheck: {
        Key: { directoryTeamId: 'workspace-1#team#core', recordKey: 'project-agent-policy#refero' },
        ConditionExpression: 'attribute_not_exists(#recordKey)',
      },
    })
    expect(store.createProjectAgentPolicyRevisionCheck('workspace-1', 'core', 'refero', 3)).toMatchObject({
      ConditionCheck: {
        ConditionExpression: '#revision = :revision',
        ExpressionAttributeValues: { ':revision': 3 },
      },
    })
  })
})
