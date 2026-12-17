import { expect, test } from 'bun:test'
import { readWorkItemCompletionGatePullRequests, type AgentRunPullRequestStatus, type AgentSettings, type ConnectorInstallation } from '@mukuroji/contracts'
import { CONNECTOR_PROVIDER_HISTORY_TOO_LONG, ConnectorRuntimeError } from '../../modules/developer-platform/connector-oauth'
import {
  InMemoryAgentRunArtifactStatusStore,
  createDefaultAgentSettings,
  type PullRequestStatusReader,
  type StoredAgentRunReport,
} from '../../modules/agent-runs'
import {
  ARTIFACT_STATUS_REFRESH_INTERVAL_MS,
  ARTIFACT_STATUS_STALE_AFTER_MS,
  createConnectorPullRequestStatusReader,
  readWorkItemArtifactStatuses,
  verifyWorkItemArtifactStatusesNow,
  type ArtifactStatusDependencies,
} from './agent-run-artifact-status-access'

/** Work Item the tests read. */
const target = { directoryId: 'workspace', teamId: 'team', workItemId: 'item' }

/** Open pull request with passing checks. */
const openPullRequest: AgentRunPullRequestStatus = {
  state: 'open', draft: false, headSha: 'a'.repeat(40), checks: 'success', review: 'none',
}

/**
 * Builds a stored report that lists the given artifact URLs.
 *
 * @param sequence - Report position.
 * @param urls - Pull request URLs.
 * @returns The report.
 */
function report(sequence: number, urls: string[]): StoredAgentRunReport {
  return {
    schemaVersion: 1, runId: 'run', teamId: 'team', workItemId: 'item', sequence, kind: 'progress',
    commentId: `comment-${sequence}`, verifications: [], createdAt: '2026-11-26T00:00:00.000Z',
    artifacts: urls.map((url) => ({ type: 'pull-request', url })),
    directoryId: 'workspace', createdBy: 'member',
  }
}

/**
 * Builds the dependencies of one read.
 *
 * @param reports - Work Item reports, newest first.
 * @param reader - Provider reader.
 * @param settings - Team Agent settings changes.
 * @returns Dependencies and the status store.
 */
function dependencies(
  reports: StoredAgentRunReport[],
  reader: PullRequestStatusReader,
  settings: Partial<AgentSettings> = {},
): ArtifactStatusDependencies & { statuses: InMemoryAgentRunArtifactStatusStore, settings: Partial<AgentSettings> } {
  return {
    settings,
    agentRuns: {
      listWorkItemReports: async () => ({ reports }),
      getSettings: async () => ({ ...createDefaultAgentSettings('team'), ...settings, workspaceDefaultsRevision: 0 }),
    },
    statuses: new InMemoryAgentRunArtifactStatusStore(),
    reader,
  }
}

test('reads each reported pull request once, keeps fresh results, and refreshes open ones when stale', async () => {
  const reads: string[] = []
  const deps = dependencies([
    report(2, ['https://github.com/Org/Repo/pull/7', 'https://example.com/docs']),
    report(1, ['https://github.com/Org/Repo/pull/7', 'https://gitlab.com/group/app/-/merge_requests/3']),
  ], async (_workspaceId, reference) => {
    reads.push(`${reference.repository}#${reference.number}`)
    return reference.provider === 'github'
      ? { kind: 'verified', pullRequest: openPullRequest }
      : { kind: 'unverified', reason: 'unsupported-provider' }
  })
  const now = new Date('2026-11-26T01:00:00.000Z')

  const first = await readWorkItemArtifactStatuses(target, deps, now)
  expect(first.items.map((item) => [item.repository, item.verification, item.unverifiedReason])).toEqual([
    ['org/repo', 'verified', undefined],
    ['group/app', 'unverified', 'unsupported-provider'],
  ])
  expect(first.items[0]?.pullRequest).toEqual(openPullRequest)

  await readWorkItemArtifactStatuses(target, deps, new Date(now.getTime() + 1_000))
  expect(reads).toEqual(['org/repo#7', 'group/app#3'])

  await readWorkItemArtifactStatuses(target, deps, new Date(now.getTime() + ARTIFACT_STATUS_STALE_AFTER_MS))
  // The second refresh starts at the next reference.
  expect(reads).toEqual(['org/repo#7', 'group/app#3', 'group/app#3', 'org/repo#7'])
})

test('does not read a repository outside the Team allowlist, and never reads a merged pull request again', async () => {
  const reads: string[] = []
  const deps = dependencies([
    report(1, ['https://github.com/org/allowed/pull/1', 'https://github.com/org/other/pull/2']),
  ], async (_workspaceId, reference) => {
    reads.push(reference.repository)
    return { kind: 'verified', pullRequest: { ...openPullRequest, state: 'merged', review: 'approved', mergedAt: '2026-11-25T00:00:00.000Z' } }
  }, { artifactRepositories: ['org/allowed'] })
  const now = new Date('2026-11-26T01:00:00.000Z')

  const result = await readWorkItemArtifactStatuses(target, deps, now)
  expect(result.items.map((item) => [item.repository, item.verification, item.unverifiedReason])).toEqual([
    ['org/allowed', 'verified', undefined],
    ['org/other', 'unverified', 'repository-not-allowed'],
  ])
  await readWorkItemArtifactStatuses(target, deps, new Date(now.getTime() + 10 * ARTIFACT_STATUS_REFRESH_INTERVAL_MS))
  expect(reads).toEqual(['org/allowed'])

  // Removing the repository from the allowlist takes effect at once, even for the stored merged status.
  deps.settings.artifactRepositories = ['org/other']
  const narrowed = await readWorkItemArtifactStatuses(target, deps, new Date(now.getTime() + 11 * ARTIFACT_STATUS_REFRESH_INTERVAL_MS))
  expect(narrowed.items.map((item) => [item.repository, item.verification, item.unverifiedReason])).toEqual([
    ['org/allowed', 'unverified', 'repository-not-allowed'],
    ['org/other', 'verified', undefined],
  ])
  expect(reads).toEqual(['org/allowed', 'org/other'])
})

test('reads every pull request from the provider at once when asked to verify now, as the completion Gate does', async () => {
  let connected = true
  let reads = 0
  const deps = dependencies([report(1, ['https://github.com/org/repo/pull/1'])], async () => {
    reads += 1
    return connected
      ? { kind: 'verified', pullRequest: { ...openPullRequest, state: 'merged', review: 'approved' } }
      : { kind: 'unverified', reason: 'no-connector' }
  })
  const now = new Date('2026-11-26T01:00:00.000Z')
  await readWorkItemArtifactStatuses(target, deps, now)
  connected = false
  // A second later, within the refresh interval and while the status is fresh, a view keeps the
  // result, but a read that verifies now goes to the provider and finds the connector gone.
  const soon = new Date(now.getTime() + 1000)
  expect((await readWorkItemArtifactStatuses(target, deps, soon)).items[0]?.verification).toBe('verified')
  expect(reads).toBe(1)
  expect((await verifyWorkItemArtifactStatusesNow(target, deps, soon)).items[0]).toMatchObject({
    verification: 'unverified', unverifiedReason: 'no-connector',
  })
  expect(reads).toBe(2)
})

test('treats a pull request kept through a provider outage as unavailable when verifying now', async () => {
  let outage = false
  const deps = dependencies([report(1, ['https://github.com/org/repo/pull/1'])], async () => outage
    ? { kind: 'unverified', reason: 'unavailable' }
    : { kind: 'verified', pullRequest: { ...openPullRequest, state: 'merged', review: 'approved' } })
  const now = new Date('2026-11-26T01:00:00.000Z')
  expect((await verifyWorkItemArtifactStatusesNow(target, deps, now)).items[0]?.verification).toBe('verified')
  outage = true
  // The same instant, so a check-time comparison could not tell the kept status from a new one.
  expect((await verifyWorkItemArtifactStatusesNow(target, deps, now)).items[0]).toMatchObject({
    verification: 'unverified', unverifiedReason: 'unavailable',
  })
  // A view keeps showing the stored result through the outage.
  expect((await readWorkItemArtifactStatuses(target, deps, now)).items[0]?.verification).toBe('verified')
})

test('saves the reads that finish within the time budget and leaves the rest for a later view', async () => {
  const deps = {
    ...dependencies([report(1, ['https://github.com/org/fast/pull/1', 'https://github.com/org/slow/pull/2'])], (_workspaceId, reference) =>
      reference.repository === 'org/fast'
        ? Promise.resolve({ kind: 'verified' as const, pullRequest: openPullRequest })
        : new Promise<never>(() => {})),
    refreshBudgetMs: 20,
  }
  const now = new Date('2026-11-26T01:00:00.000Z')

  const result = await readWorkItemArtifactStatuses(target, deps, now)
  expect(result.items.map((item) => [item.repository, item.verification, item.unverifiedReason])).toEqual([
    ['org/fast', 'verified', undefined],
    ['org/slow', 'unverified', 'unavailable'],
  ])
  expect([...(deps.statuses.statuses.values().next().value?.keys() ?? [])]).toEqual(['https://github.com/org/fast/pull/1'])
})

test('starts each refresh at a different reference, so slow ones at the front cannot starve the rest', async () => {
  const urls = Array.from({ length: 6 }, (_, index) => `https://github.com/org/r${index}/pull/1`)
  const deps = {
    ...dependencies([report(1, urls)], (_workspaceId, reference) =>
      reference.repository === 'org/r5'
        ? Promise.resolve({ kind: 'verified' as const, pullRequest: openPullRequest })
        : new Promise<never>(() => {})),
    refreshBudgetMs: 10,
  }
  const start = new Date('2026-11-26T01:00:00.000Z').getTime()
  let verified = false
  for (let refresh = 0; refresh < urls.length && !verified; refresh += 1) {
    const result = await readWorkItemArtifactStatuses(target, deps, new Date(start + refresh * ARTIFACT_STATUS_REFRESH_INTERVAL_MS))
    verified = result.items.some((item) => item.repository === 'org/r5' && item.verification === 'verified')
  }
  expect(verified).toBeTrue()
})

test('moves each reference on through the accounts once per round, whichever refreshes start it', async () => {
  const urls = Array.from({ length: 3 }, (_, index) => `https://github.com/org/r${index}/pull/1`)
  const leading: Array<[string, number | undefined]> = []
  const deps = {
    ...dependencies([report(1, urls)], (_workspaceId, reference, round) => {
      // Every check runs past the budget, so every reference stays stale.
      leading.push([reference.repository, round])
      return new Promise<never>(() => {})
    }),
    refreshBudgetMs: 5,
  }
  const start = new Date('2026-11-26T01:00:00.000Z').getTime()
  for (let refresh = 0; refresh < 6; refresh += 1) {
    const before = leading.length
    await readWorkItemArtifactStatuses(target, deps, new Date(start + refresh * ARTIFACT_STATUS_REFRESH_INTERVAL_MS))
    leading.splice(before + 1)
  }
  expect(leading).toEqual([
    ['org/r0', 1], ['org/r1', 1], ['org/r2', 1],
    ['org/r0', 2], ['org/r1', 2], ['org/r2', 2],
  ])
})

test('keeps a verified status through a short provider outage', async () => {
  let available = true
  const deps = dependencies([report(1, ['https://github.com/org/repo/pull/1'])], async () => available
    ? { kind: 'verified', pullRequest: openPullRequest }
    : { kind: 'unverified', reason: 'unavailable' })
  const now = new Date('2026-11-26T01:00:00.000Z')
  await readWorkItemArtifactStatuses(target, deps, now)
  available = false

  const laterAt = new Date(now.getTime() + ARTIFACT_STATUS_STALE_AFTER_MS)
  const later = await readWorkItemArtifactStatuses(target, deps, laterAt)
  expect(later.items[0]).toMatchObject({ verification: 'verified', checkedAt: now.toISOString() })
  // A completion Gate does not judge the status kept through the outage.
  expect(readWorkItemCompletionGatePullRequests(later, laterAt).items[0])
    .toMatchObject({ verification: 'unverified', unverifiedReason: 'unavailable' })
  expect(readWorkItemCompletionGatePullRequests(later, new Date(now.getTime() + 1_000)).items).toEqual(later.items)
  const merged = later.items.map((item) => ({ ...item, pullRequest: { ...openPullRequest, state: 'merged' as const, review: 'approved' as const } }))
  expect(readWorkItemCompletionGatePullRequests({ items: merged }, laterAt).items).toEqual(merged)
})

/**
 * Builds a connector installation.
 *
 * @param id - Installation ID.
 * @param patch - Field changes.
 * @returns The installation.
 */
function installation(id: string, patch: Partial<ConnectorInstallation> = {}): ConnectorInstallation {
  return {
    id, category: 'source-control', provider: 'github', name: id, status: 'connected', scopes: [],
    installedByUserId: 'member', installedAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
    ...patch,
  }
}

test('the connector reader tries each connected GitHub account and maps failures to reasons', async () => {
  const reference = { url: 'https://github.com/org/repo/pull/1', provider: 'github' as const, repository: 'org/repo', number: 1 }
  const tried: string[] = []
  const reader = createConnectorPullRequestStatusReader({
    listConnectors: async () => [
      installation('gitlab', { provider: 'gitlab' }),
      installation('off', { status: 'disconnected' }),
      installation('first'),
      installation('second'),
    ],
    getEngine: async () => ({
      readPullRequest: async (_workspaceId, installationId) => {
        tried.push(installationId)
        if (installationId === 'first') throw new ConnectorRuntimeError('ConnectorExternalResourceMissing', 'Missing.')
        return openPullRequest
      },
    }),
  })

  expect(await reader('workspace', reference)).toEqual({ kind: 'verified', pullRequest: openPullRequest })
  expect(tried).toEqual(['first', 'second'])
  expect(await reader('workspace', { ...reference, provider: 'gitlab' })).toEqual({ kind: 'unverified', reason: 'unsupported-provider' })

  const none = createConnectorPullRequestStatusReader({ listConnectors: async () => [], getEngine: async () => { throw new Error('unused') } })
  expect(await none('workspace', reference)).toEqual({ kind: 'unverified', reason: 'no-connector' })

  const unconfigured = createConnectorPullRequestStatusReader({
    listConnectors: async () => [installation('first')],
    getEngine: async () => { throw new ConnectorRuntimeError('ConnectorRuntimeUnavailable', 'Off.', { retryable: true }) },
  })
  expect(await unconfigured('workspace', reference)).toEqual({ kind: 'unverified', reason: 'no-connector' })

  const hidden = createConnectorPullRequestStatusReader({
    listConnectors: async () => [installation('first')],
    getEngine: async () => ({
      readPullRequest: async () => { throw new ConnectorRuntimeError('ConnectorExternalResourceMissing', 'Missing.') },
    }),
  })
  expect(await hidden('workspace', reference)).toEqual({ kind: 'unverified', reason: 'not-accessible' })

  const outage = createConnectorPullRequestStatusReader({
    listConnectors: async () => [installation('first')],
    getEngine: async () => ({
      readPullRequest: async () => { throw new ConnectorRuntimeError('ConnectorProviderUnavailable', 'Down.', { retryable: true }) },
    }),
  })
  expect(await outage('workspace', reference)).toEqual({ kind: 'unverified', reason: 'unavailable' })
})

test('the connector reader tries the repository owner\'s account first and reaches accounts past the third', async () => {
  const reference = { url: 'https://github.com/org/repo/pull/1', provider: 'github' as const, repository: 'org/repo', number: 1 }
  const tried: string[] = []
  const reader = createConnectorPullRequestStatusReader({
    listConnectors: async () => [
      installation('a'), installation('b'), installation('c'), installation('d'),
      installation('owner', { externalAccountName: 'Org' }),
    ],
    getEngine: async () => ({
      readPullRequest: async (_workspaceId, installationId) => {
        tried.push(installationId)
        if (installationId !== 'd') throw new ConnectorRuntimeError('ConnectorExternalResourceMissing', 'Missing.')
        return openPullRequest
      },
    }),
  })

  expect(await reader('workspace', reference)).toEqual({ kind: 'verified', pullRequest: openPullRequest })
  // The owner's account goes first; the fourth other account is still tried.
  expect(tried).toEqual(['owner', 'a', 'b', 'c', 'd'])
})

test('reads report pages until a pull request is found, and flags a read that stops before the oldest report', async () => {
  /**
   * Serves reports 100 at a time, newest first.
   *
   * @param all - Every report, newest first.
   * @param pages - Receives the cursor of each page read.
   * @returns The report store.
   */
  function paged(all: StoredAgentRunReport[], pages: Array<string | undefined>): ArtifactStatusDependencies['agentRuns'] {
    return {
      listWorkItemReports: async (_directoryId, _teamId, _workItemId, cursor) => {
        pages.push(cursor)
        const start = cursor === undefined ? 0 : Number(cursor)
        const end = start + 100
        return { reports: all.slice(start, end), ...(end < all.length ? { nextCursor: String(end) } : {}) }
      },
      getSettings: async () => ({ ...createDefaultAgentSettings('team'), workspaceDefaultsRevision: 0 }),
    }
  }
  const reader: PullRequestStatusReader = async () => ({ kind: 'verified', pullRequest: openPullRequest })
  const now = new Date('2026-11-26T01:00:00.000Z')
  // 600 reports without a pull request come after the one that names it.
  const older = [...Array.from({ length: 600 }, (_, index) => report(700 - index, [])), report(1, ['https://github.com/org/repo/pull/1'])]
  const olderPages: Array<string | undefined> = []
  const found = await readWorkItemArtifactStatuses(
    target, { ...dependencies([], reader), agentRuns: paged(older, olderPages) }, now,
  )
  expect(found.items.map((item) => item.number)).toEqual([1])
  expect(found.incomplete).toBeUndefined()
  expect(olderPages).toHaveLength(7)

  const tooMany = Array.from({ length: 2_100 }, (_, index) => report(3_000 - index, []))
  const truncated = await readWorkItemArtifactStatuses(target, { ...dependencies([], reader), agentRuns: paged(tooMany, []) }, now)
  expect(truncated).toMatchObject({ items: [], incomplete: true })
})

test('flags a read that leaves a reported pull request out, and counts pull request URLs it cannot read', async () => {
  const reader: PullRequestStatusReader = async () => ({ kind: 'verified', pullRequest: openPullRequest })
  const now = new Date('2026-11-26T01:00:00.000Z')
  const urls = Array.from({ length: 21 }, (_, index) => `https://github.com/org/repo/pull/${index + 1}`)
  const capped = await readWorkItemArtifactStatuses(target, dependencies([report(1, urls)], reader), now)
  expect(capped.items).toHaveLength(20)
  expect(capped.incomplete).toBeTrue()
  const exact = await readWorkItemArtifactStatuses(target, dependencies([report(1, urls.slice(0, 20))], reader), now)
  expect(exact.items).toHaveLength(20)
  expect(exact.incomplete).toBeUndefined()
  expect(exact.unrecognizedCount).toBeUndefined()

  const details = await readWorkItemArtifactStatuses(target, dependencies([
    report(2, ['https://bitbucket.org/org/repo/pull-requests/7', 'https://github.com/org/repo/pull/1']),
    report(1, ['https://bitbucket.org/org/repo/pull-requests/7', 'https://gitlab.example.com/group/app/-/merge_requests/3']),
  ], reader), now)
  expect(details.items.map((item) => item.number)).toEqual([1])
  expect(details.unrecognizedCount).toBe(2)
})

test('the connector reader reaches accounts past the first ten on a later read, and does not call the pull request inaccessible before', async () => {
  const reference = { url: 'https://github.com/org/repo/pull/1', provider: 'github' as const, repository: 'org/repo', number: 1 }
  // Twenty accounts and a refresh period that is a multiple of ten: a clock-based start would
  // land on the same ten accounts every time. Only the fifteenth can read the pull request.
  const accounts = Array.from({ length: 20 }, (_, index) => installation(`account-${index + 1}`))
  const starts = [0, 0, 10]
  const tried: string[][] = []
  let current: string[] = []
  const reader = createConnectorPullRequestStatusReader({
    listConnectors: async () => accounts,
    getEngine: async () => ({
      readPullRequest: async (_workspaceId, installationId) => {
        current.push(installationId)
        if (installationId !== 'account-15') throw new ConnectorRuntimeError('ConnectorExternalResourceMissing', 'Missing.')
        return openPullRequest
      },
    }),
  }, (size) => {
    expect(size).toBe(20)
    current = []
    tried.push(current)
    return starts.shift() ?? 0
  })

  // Each unsuccessful read leaves accounts untried, so the result is not final.
  expect(await reader('workspace', reference)).toEqual({ kind: 'unverified', reason: 'unavailable' })
  expect(await reader('workspace', reference)).toEqual({ kind: 'unverified', reason: 'unavailable' })
  expect(tried[0]).toHaveLength(10)
  expect(tried[0]?.at(-1)).toBe('account-10')
  expect(await reader('workspace', reference)).toEqual({ kind: 'verified', pullRequest: openPullRequest })
  expect(tried[2]?.[0]).toBe('account-11')
})

test('a viewed Work Item reaches every account in turn when refreshes come at the stale period', async () => {
  // Twenty accounts that cannot all be tried in one read, refreshed every two minutes; only the
  // fifteenth can read the pull request. Each refresh continues after the accounts the one before
  // tried, so the pull request is verified on the second refresh, whatever the timing.
  const accounts = Array.from({ length: 20 }, (_, index) => installation(`account-${index + 1}`))
  const tried: string[] = []
  const reader = createConnectorPullRequestStatusReader({
    listConnectors: async () => accounts,
    getEngine: async () => ({
      readPullRequest: async (_workspaceId, installationId) => {
        tried.push(installationId)
        if (installationId !== 'account-15') throw new ConnectorRuntimeError('ConnectorExternalResourceMissing', 'Missing.')
        return openPullRequest
      },
    }),
  }, () => { throw new Error('A refresh never starts at a random account.') })
  const deps = dependencies([report(1, ['https://github.com/org/repo/pull/1'])], reader)
  const start = new Date('2026-11-26T01:00:00.000Z').getTime()
  const first = await readWorkItemArtifactStatuses(target, deps, new Date(start))
  expect(first.items[0]).toMatchObject({ verification: 'unverified', unverifiedReason: 'unavailable' })
  expect(tried).toEqual(Array.from({ length: 10 }, (_, index) => `account-${index + 1}`))
  const second = await readWorkItemArtifactStatuses(target, deps, new Date(start + ARTIFACT_STATUS_STALE_AFTER_MS))
  expect(second.items[0]).toMatchObject({ verification: 'verified', pullRequest: openPullRequest })
  expect(tried.slice(10, 15)).toEqual(['account-11', 'account-12', 'account-13', 'account-14', 'account-15'])
})

test('each full pass over the accounts starts one later, so every account is eventually tried first', async () => {
  const reference = { url: 'https://github.com/org/repo/pull/1', provider: 'github' as const, repository: 'org/repo', number: 1 }
  const accounts = Array.from({ length: 20 }, (_, index) => installation(`account-${index + 1}`))
  const firsts: string[] = []
  let first = true
  const reader = createConnectorPullRequestStatusReader({
    listConnectors: async () => accounts,
    getEngine: async () => ({
      readPullRequest: async (_workspaceId, installationId) => {
        if (first) firsts.push(installationId)
        first = false
        throw new ConnectorRuntimeError('ConnectorExternalResourceMissing', 'Missing.')
      },
    }),
  })
  for (let refresh = 1; refresh <= 40; refresh += 1) {
    first = true
    await reader('workspace', reference, refresh)
  }
  // A slow account at a window's start would otherwise use every refresh's time budget.
  expect(firsts.slice(0, 4)).toEqual(['account-1', 'account-11', 'account-2', 'account-12'])
  expect(new Set(firsts).size).toBe(20)
})

test('does not keep an earlier verified status when the check history grew too long to judge', async () => {
  let tooLong = false
  const reader = createConnectorPullRequestStatusReader({
    listConnectors: async () => [installation('account-1'), installation('account-2')],
    getEngine: async () => ({
      readPullRequest: async (_workspaceId, installationId) => {
        if (!tooLong) return openPullRequest
        // One account cannot read the pull request; the other finds too many check runs to judge.
        if (installationId === 'account-1') throw new ConnectorRuntimeError(CONNECTOR_PROVIDER_HISTORY_TOO_LONG, 'Too many.')
        throw new ConnectorRuntimeError('ConnectorExternalResourceMissing', 'Missing.')
      },
    }),
  })
  const deps = dependencies([report(1, ['https://github.com/org/repo/pull/1'])], reader)
  const now = new Date('2026-11-26T01:00:00.000Z')
  expect((await readWorkItemArtifactStatuses(target, deps, now)).items[0]).toMatchObject({ verification: 'verified' })
  tooLong = true
  const later = await readWorkItemArtifactStatuses(target, deps, new Date(now.getTime() + ARTIFACT_STATUS_STALE_AFTER_MS))
  // The old checks are not shown as current; the pull request is unchecked until the history can be read.
  expect(later.items[0]).toMatchObject({ verification: 'unverified', unverifiedReason: 'unavailable' })
  expect(later.items[0]?.pullRequest).toBeUndefined()
})
