import {
  AGENT_RUN_ARTIFACT_STATUS_STALE_AFTER_MS,
  WORK_ITEM_ARTIFACT_STATUS_MAX_ITEMS,
  type AgentRunArtifactStatus,
  type AgentRunPullRequestStatus,
  type ConnectorInstallation,
  type WorkItemArtifactStatusesResponse,
} from '@mukuroji/contracts'
import { CONNECTOR_PROVIDER_HISTORY_TOO_LONG, ConnectorRuntimeError } from '../../modules/developer-platform/connector-oauth'
import {
  collectPullRequestArtifacts,
  countUnrecognizedPullRequestArtifacts,
  createUnverifiedArtifactStatus,
  isArtifactRepositoryAllowed,
  isFinalArtifactStatus,
  type AgentRunArtifactStatusStore,
  type AgentRunStore,
  type PullRequestArtifactReference,
  type PullRequestStatusReadResult,
  type PullRequestStatusReader,
  type StoredAgentRunReport,
} from '../../modules/agent-runs'

/** Age after which an open pull request's stored status is read again from the provider. */
export const ARTIFACT_STATUS_STALE_AFTER_MS = AGENT_RUN_ARTIFACT_STATUS_STALE_AFTER_MS

/** Shortest interval between two provider refreshes of one Work Item's artifacts. */
export const ARTIFACT_STATUS_REFRESH_INTERVAL_MS = 60_000

/**
 * Longest time one read spends on provider refreshes. The API Lambda stops at 20 seconds and one
 * provider request may take 10, so reads still running at this point are left for a later view.
 */
export const ARTIFACT_STATUS_REFRESH_BUDGET_MS = 8_000

/**
 * Report pages read to find a Work Item's newest pull request artifacts. Reading stops sooner once
 * {@link WORK_ITEM_ARTIFACT_STATUS_MAX_ITEMS} are found.
 */
const maximumReportPages = 20

/** Pull requests read from the provider at once. */
const readConcurrency = 5

/** Stores and reader one artifact status read uses. */
export type ArtifactStatusDependencies = {
  /** Agent Run reports and Team Agent settings. */
  agentRuns: Pick<AgentRunStore, 'listWorkItemReports' | 'getSettings'>
  /** Stored artifact statuses. */
  statuses: AgentRunArtifactStatusStore
  /** Provider reader of the Workspace's connectors. */
  reader: PullRequestStatusReader
  /** Time budget of provider refreshes; {@link ARTIFACT_STATUS_REFRESH_BUDGET_MS} when omitted. */
  refreshBudgetMs?: number
}

/** Work Item whose artifact statuses are read; the caller has already authorized the viewer. */
export type ArtifactStatusTarget = {
  /** Workspace ID. */
  directoryId: string
  /** Team ID. */
  teamId: string
  /** Work Item ID. */
  workItemId: string
}

/**
 * Reads the verification of a Work Item's reported pull requests (ADR 0103). Stored statuses are
 * returned as they are while fresh; a missing status, or an open pull request's status older than
 * {@link ARTIFACT_STATUS_STALE_AFTER_MS}, is read again from the provider, at most once per
 * {@link ARTIFACT_STATUS_REFRESH_INTERVAL_MS} for the Work Item. Merged pull requests are not read again.
 * A repository outside the Team's current allowlist is reported as not allowed, whatever is stored.
 *
 * @param target - Authorized Work Item.
 * @param dependencies - Stores and reader.
 * @param now - Read time.
 * @returns One status per distinct reported pull request URL, newest report first.
 */
export async function readWorkItemArtifactStatuses(
  target: ArtifactStatusTarget,
  dependencies: ArtifactStatusDependencies,
  now: Date = new Date(),
): Promise<WorkItemArtifactStatusesResponse> {
  return (await readArtifactStatuses(target, dependencies, now, false)).response
}

/**
 * Reads every allowed reported pull request from the provider now, however fresh or final its
 * stored status, without waiting for the Work Item's refresh interval, as the completion Gate does
 * when it completes a Work Item (ADR 0146). A pull request this read did not verify, because the
 * provider could not be read or the time budget ran out, is returned as `unavailable`, however
 * recently it was verified before. The stored statuses a view returns are kept as they are.
 *
 * @param target - Authorized Work Item.
 * @param dependencies - Stores and reader.
 * @param now - Read time.
 * @returns One status per distinct reported pull request URL, newest report first.
 */
export async function verifyWorkItemArtifactStatusesNow(
  target: ArtifactStatusTarget,
  dependencies: ArtifactStatusDependencies,
  now: Date = new Date(),
): Promise<WorkItemArtifactStatusesResponse> {
  const { response, verifiedNow } = await readArtifactStatuses(target, dependencies, now, true)
  return {
    ...response,
    items: response.items.map((item) => item.verification === 'verified' && !verifiedNow.has(item.url)
      ? createUnverifiedArtifactStatus(item, 'unavailable', now)
      : item),
  }
}

/**
 * Reads the artifact statuses, refreshing the stale ones, or every allowed one when verifying now.
 *
 * @param target - Authorized Work Item.
 * @param dependencies - Stores and reader.
 * @param now - Read time.
 * @param verifyNow - Whether every allowed pull request is read now without waiting for the interval.
 * @returns The statuses, and the URLs this read verified with the provider.
 */
async function readArtifactStatuses(
  target: ArtifactStatusTarget,
  dependencies: ArtifactStatusDependencies,
  now: Date,
  verifyNow: boolean,
): Promise<{ response: WorkItemArtifactStatusesResponse, verifiedNow: ReadonlySet<string> }> {
  const { references, complete, unrecognizedCount } = await readNewestReferences(target, dependencies.agentRuns)
  // The allowlist is applied to every read, so a repository removed from it stops showing as
  // verified at once, even for a merged pull request that is never read again.
  const { artifactRepositories } = await dependencies.agentRuns.getSettings(target.directoryId, target.teamId)
  const allowed = references.filter((reference) => isArtifactRepositoryAllowed(artifactRepositories, reference.repository))
  const stored = new Map((await dependencies.statuses.getStatuses(
    target.directoryId, target.teamId, target.workItemId, allowed.map((reference) => reference.url),
  )).map((status) => [status.url, status]))
  const stale = verifyNow ? allowed : allowed.filter((reference) => needsRefresh(stored.get(reference.url), now))
  // A read that verifies now still claims, so the account rotation keeps moving, but does not wait.
  const refresh = stale.length > 0
    ? await dependencies.statuses.claimRefresh(
      target.directoryId, target.teamId, target.workItemId, now, verifyNow ? 0 : ARTIFACT_STATUS_REFRESH_INTERVAL_MS,
    )
    : undefined
  const verifiedNow = new Set<string>()
  if (refresh !== undefined) {
    // Each stale reference leads one refresh in every round, and a leading check always starts, so
    // the reader moves on through the accounts once per round for every reference, whichever
    // refreshes start the references behind it.
    const round = Math.floor((refresh - 1) / stale.length) + 1
    const refreshed = await refreshWithinBudget(
      rotateForRefresh(stale, refresh),
      (reference) => checkReference(target.directoryId, reference, stored.get(reference.url), dependencies.reader, round, now),
      dependencies.refreshBudgetMs ?? ARTIFACT_STATUS_REFRESH_BUDGET_MS,
    )
    await dependencies.statuses.saveStatuses(target.directoryId, target.teamId, target.workItemId, refreshed)
    for (const status of refreshed) {
      // A status kept through a provider outage is the stored one itself, not a new verification.
      if (status.verification === 'verified' && status !== stored.get(status.url)) verifiedNow.add(status.url)
      stored.set(status.url, status)
    }
  }
  const allowedUrls = new Set(allowed.map((reference) => reference.url))
  return {
    response: {
      teamId: target.teamId,
      workItemId: target.workItemId,
      items: references.map((reference) => {
        if (!allowedUrls.has(reference.url)) return createUnverifiedArtifactStatus(reference, 'repository-not-allowed', now)
        // A reference another viewer is refreshing for the first time shows as unavailable until then.
        return stored.get(reference.url) ?? createUnverifiedArtifactStatus(reference, 'unavailable', now)
      }),
      ...(complete ? {} : { incomplete: true as const }),
      // A completion Gate must not take these for no reported pull request (ADR 0146).
      ...(unrecognizedCount > 0 ? { unrecognizedCount } : {}),
    },
    verifiedNow,
  }
}

/**
 * Starts each refresh at a different reference, moving on by one with each claimed refresh, so slow
 * references at the front cannot use up every budget and keep the ones behind them unchecked.
 *
 * @param references - Stale references, newest report first.
 * @param refresh - The Work Item's refresh sequence.
 * @returns The same references, starting at this refresh's position.
 */
function rotateForRefresh(
  references: readonly PullRequestArtifactReference[],
  refresh: number,
): PullRequestArtifactReference[] {
  const start = (refresh - 1) % references.length
  return [...references.slice(start), ...references.slice(0, start)]
}

/**
 * Checks references a few at a time until all are done or the budget runs out. Checks still
 * running at the deadline are dropped, so the read keeps the stored or unverified status for them
 * and the finished ones are still saved.
 *
 * @param references - References to check.
 * @param check - Check of one reference.
 * @param budgetMs - Time budget.
 * @returns The statuses of the checks that finished in time.
 */
async function refreshWithinBudget(
  references: readonly PullRequestArtifactReference[],
  check: (reference: PullRequestArtifactReference) => Promise<AgentRunArtifactStatus>,
  budgetMs: number,
): Promise<AgentRunArtifactStatus[]> {
  const deadline = Date.now() + budgetMs
  const finished: AgentRunArtifactStatus[] = []
  let next = 0
  /** Takes the next reference until none are left or the deadline passes. */
  const worker = async () => {
    while (next < references.length && Date.now() < deadline) {
      const reference = references[next]
      next += 1
      if (reference !== undefined) finished.push(await check(reference))
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.all(Array.from({ length: Math.min(readConcurrency, references.length) }, worker)),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, budgetMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
  // A copy, so a check that finishes after the deadline is not saved with this read.
  return [...finished]
}

/**
 * Reads the Work Item's newest reports until they name more pull requests than one read verifies, or
 * none are left.
 *
 * @param target - Work Item.
 * @param agentRuns - Report store.
 * @returns The newest distinct pull request references, newest report first; whether every reported
 * pull request is among them; and how many reported pull request URLs could not be recognized.
 */
async function readNewestReferences(
  target: ArtifactStatusTarget,
  agentRuns: Pick<AgentRunStore, 'listWorkItemReports'>,
): Promise<{ references: PullRequestArtifactReference[], complete: boolean, unrecognizedCount: number }> {
  const reports: StoredAgentRunReport[] = []
  let cursor: string | undefined
  for (let page = 0; page < maximumReportPages; page += 1) {
    const result = await agentRuns.listWorkItemReports(target.directoryId, target.teamId, target.workItemId, cursor, 100)
    reports.push(...result.reports)
    // One more than is verified, so a read that leaves a reported pull request out says so.
    const references = collectPullRequestArtifacts(reports, WORK_ITEM_ARTIFACT_STATUS_MAX_ITEMS + 1)
    if (references.length > WORK_ITEM_ARTIFACT_STATUS_MAX_ITEMS) {
      return { references: references.slice(0, WORK_ITEM_ARTIFACT_STATUS_MAX_ITEMS), complete: false, unrecognizedCount: countUnrecognizedPullRequestArtifacts(reports) }
    }
    if (result.nextCursor === undefined) {
      return { references, complete: true, unrecognizedCount: countUnrecognizedPullRequestArtifacts(reports) }
    }
    cursor = result.nextCursor
  }
  return {
    references: collectPullRequestArtifacts(reports),
    complete: false,
    unrecognizedCount: countUnrecognizedPullRequestArtifacts(reports),
  }
}

/**
 * Checks whether a stored status must be read again.
 *
 * @param status - Stored status, if any.
 * @param now - Read time.
 * @returns True when the status is missing, or older than the stale age and not final.
 */
function needsRefresh(status: AgentRunArtifactStatus | undefined, now: Date): boolean {
  if (status === undefined) return true
  if (isFinalArtifactStatus(status)) return false
  return now.getTime() - Date.parse(status.checkedAt) >= ARTIFACT_STATUS_STALE_AFTER_MS
}

/**
 * Checks one allowed reference against the provider. When the provider cannot be read
 * for a moment, a previously verified status is kept with its old check time, so a short outage
 * does not turn a verified pull request into an unverified one.
 *
 * @param workspaceId - Workspace ID.
 * @param reference - Pull request reference the Team's allowlist permits.
 * @param previous - Stored status, if any.
 * @param reader - Provider reader.
 * @param round - Round of the Work Item's refreshes in which every stale reference led once,
 * passed on to the reader.
 * @param now - Check time.
 * @returns The status to store.
 */
async function checkReference(
  workspaceId: string,
  reference: PullRequestArtifactReference,
  previous: AgentRunArtifactStatus | undefined,
  reader: PullRequestStatusReader,
  round: number,
  now: Date,
): Promise<AgentRunArtifactStatus> {
  const result = await reader(workspaceId, reference, round)
  if (result.kind === 'unverified') {
    // A history too long to judge is not an outage, so the earlier result would stay forever.
    if (result.reason === 'unavailable' && result.lasting !== true && previous?.verification === 'verified') return previous
    return createUnverifiedArtifactStatus(reference, result.reason, now)
  }
  return {
    url: reference.url,
    provider: reference.provider,
    repository: reference.repository,
    number: reference.number,
    verification: 'verified',
    pullRequest: result.pullRequest,
    checkedAt: now.toISOString(),
  }
}

/**
 * Connected installations tried for one pull request, so a Workspace with many accounts stays
 * bounded. The account named like the repository owner is tried first, so the cap rarely matters,
 * and the read's time budget stops the rest.
 */
const maximumInstallationsPerRead = 10

/** Connector engine method the pull request reader uses. */
export type PullRequestConnectorEngine = {
  /**
   * Reads a pull request through a connected installation.
   *
   * @param workspaceId - Workspace of the installation.
   * @param installationId - Installation ID.
   * @param reference - Repository and pull request number.
   * @returns The pull request state, checks, and reviews.
   */
  readPullRequest(
    workspaceId: string,
    installationId: string,
    reference: { repository: string, number: number },
  ): Promise<AgentRunPullRequestStatus>
}

/** Connector reads the pull request reader needs. */
export type PullRequestReaderConnectors = {
  /** Lists the Workspace's connector installations. */
  listConnectors(workspaceId: string): Promise<ConnectorInstallation[]>
  /** Loads the connector engine; throws ConnectorRuntimeUnavailable when connectors are not configured. */
  getEngine(): Promise<PullRequestConnectorEngine>
}

/**
 * Creates the reader that verifies a pull request through the Workspace's own connected accounts
 * (ADR 0103). Only GitHub is read; a GitLab merge request is reported as an unsupported provider.
 * Each connected GitHub installation is tried in turn until one can read the pull request, so the
 * result never shows a repository that none of the Workspace's accounts can read.
 *
 * When the Workspace has more accounts than one read tries, the refresh round picks where among
 * them a read starts: each round continues after the accounts the one before tried,
 * so every account is tried within a bounded number of refreshes, whatever the timing. A read
 * without a sequence starts at a random account. An unread pull request is reported as
 * `unavailable` rather than `not-accessible`, since an untried account might read it.
 *
 * @param connectors - Installation list and engine loader.
 * @param pickStart - Chooses where a read without a refresh sequence starts, from 0 to below `size`.
 * @returns The reader.
 */
export function createConnectorPullRequestStatusReader(
  connectors: PullRequestReaderConnectors,
  pickStart: (size: number) => number = pickRandomIndex,
): PullRequestStatusReader {
  return async (workspaceId, reference, refresh) => {
    if (reference.provider !== 'github') return { kind: 'unverified', reason: 'unsupported-provider' }
    let installations: ConnectorInstallation[]
    let untried = false
    try {
      const candidates = orderInstallationsForRepository(
        (await connectors.listConnectors(workspaceId)).filter((installation) => installation.provider === 'github' &&
          (installation.status === 'connected' || installation.status === 'degraded')),
        reference.repository,
        (size, window) => refresh === undefined ? pickStart(size) : refreshStart(refresh, size, window),
      )
      installations = candidates.slice(0, maximumInstallationsPerRead)
      untried = candidates.length > installations.length
    } catch (error) {
      console.error(error)
      return { kind: 'unverified', reason: 'unavailable' }
    }
    if (installations.length === 0) return { kind: 'unverified', reason: 'no-connector' }
    let engine: PullRequestConnectorEngine
    try {
      engine = await connectors.getEngine()
    } catch (error) {
      if (error instanceof ConnectorRuntimeError && error.code === 'ConnectorRuntimeUnavailable') {
        return { kind: 'unverified', reason: 'no-connector' }
      }
      console.error(error)
      return { kind: 'unverified', reason: 'unavailable' }
    }
    let result: PullRequestStatusReadResult = { kind: 'unverified', reason: untried ? 'unavailable' : 'not-accessible' }
    for (const installation of installations) {
      try {
        return {
          kind: 'verified',
          pullRequest: await engine.readPullRequest(workspaceId, installation.id, {
            repository: reference.repository,
            number: reference.number,
          }),
        }
      } catch (error) {
        const reason = toUnverifiedReason(error, result)
        const lasting = error instanceof ConnectorRuntimeError && error.code === CONNECTOR_PROVIDER_HISTORY_TOO_LONG
        result = lasting || (reason === 'unavailable' && result.kind === 'unverified' && result.lasting === true)
          ? { kind: 'unverified', reason: 'unavailable', lasting: true }
          : { kind: 'unverified', reason }
      }
    }
    return result
  }
}

/**
 * Orders installations so the ones whose account is named like the repository owner come first.
 * When the others do not all fit in one read, they start at a chosen position and wrap around, so
 * over repeated reads every account is tried.
 *
 * @param installations - Connected GitHub installations.
 * @param repository - Lowercase `owner/repo` path.
 * @param pickStart - Chooses the start position among `size` other accounts, of which one read
 * tries `window`.
 * @returns The installations in the order to try.
 */
function orderInstallationsForRepository(
  installations: ConnectorInstallation[],
  repository: string,
  pickStart: (size: number, window: number) => number,
): ConnectorInstallation[] {
  const owner = repository.split('/')[0]
  const ownsRepository = (installation: ConnectorInstallation) => installation.externalAccountName?.toLowerCase() === owner
  const owners = installations.filter(ownsRepository)
  const others = installations.filter((installation) => !ownsRepository(installation))
  if (owners.length + others.length <= maximumInstallationsPerRead) return [...owners, ...others]
  const window = Math.max(1, maximumInstallationsPerRead - owners.length)
  const picked = Math.trunc(pickStart(others.length, window))
  const start = Number.isFinite(picked) ? ((picked % others.length) + others.length) % others.length : 0
  return [...owners, ...others.slice(start), ...others.slice(0, start)]
}

/**
 * Chooses where among the other accounts a refresh starts. Each refresh continues after the window
 * the one before tried, and each full pass over the accounts starts one position later, so every
 * account is eventually the first one tried and a slow account cannot keep the accounts behind it
 * out of every refresh's time budget.
 *
 * @param refresh - Refresh round of the pull request, from 1.
 * @param size - Number of other accounts.
 * @param window - Accounts one read tries after the owners.
 * @returns Start position, reduced modulo `size` by the caller.
 */
function refreshStart(refresh: number, size: number, window: number): number {
  const advanced = (refresh - 1) * window
  return advanced + Math.floor(advanced / size)
}

/**
 * Picks a uniformly random index.
 *
 * @param size - Number of positions.
 * @returns An integer from 0 to below `size`.
 */
function pickRandomIndex(size: number): number {
  return Math.floor(Math.random() * size)
}

/**
 * Maps a failed provider read to the reason shown for the pull request. A missing or unreadable
 * pull request on one account does not hide an outage seen on another.
 *
 * @param error - Thrown value.
 * @param previous - Result of the installations tried before.
 * @returns The reason to report.
 */
function toUnverifiedReason(
  error: unknown,
  previous: PullRequestStatusReadResult,
): 'not-accessible' | 'unsupported-provider' | 'unavailable' {
  const before = previous.kind === 'unverified' && previous.reason === 'unavailable' ? 'unavailable' : 'not-accessible'
  if (!(error instanceof ConnectorRuntimeError)) {
    console.error(error)
    return 'unavailable'
  }
  if (error.code === 'ConnectorExternalResourceMissing' || error.authorizationRequired) return before
  if (error.code === 'ConnectorCapabilityUnsupported') return before === 'unavailable' ? before : 'unsupported-provider'
  return 'unavailable'
}
