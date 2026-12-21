import { createHash } from 'node:crypto'
import {
  coversWorkItemAgentCostRunRange,
  createAgentRunCostLimitExceededError,
  createAgentRunCostStillCountingError,
  createWorkItemCostLimitNotificationMetadata,
  fitsWorkItemAgentCostCheckpointRecordKey,
  isSameWorkItemGeneration,
  isWorkItemCostLimitReached,
  resolveWorkItemCostLimit,
  type AgentRunTransactItem,
  type StoredAgentRun,
  WORK_ITEM_AGENT_COST_MARK_MAX_ACTIVE_RUN_CHECKS,
  workItemAgentCostCheckpointBound,
  workItemAgentCostRunBucketRange,
  type WorkItemAgentCostMarkResult,
  type WorkItemAgentCostRunCheckpoint,
  type WorkItemGeneration,
} from '../../modules/agent-runs'
import type { AgentContext, AgentSettings, EnterpriseIdentitySnapshot, EnterprisePermissionId } from '@mukuroji/contracts'
import {
  createMutationAuditContext,
  createMutationAuditEventPut,
  getConfiguredAuditTableName,
} from '../../modules/audit/audit'
import { ProjectDataError } from '../../modules/directory'
import {
  evaluateEnterpriseProjectManager,
  listEffectiveProjectManagerKeys,
  listEnterpriseTeamManagerKeys,
} from '../../modules/enterprise-identity'
import {
  createTeamIssueDeepLink,
  createWorkItemGenerationConditionCheck,
  type TeamIssueResponseItem,
} from '../../modules/work-items'
import { mapInOrderWithConcurrency } from './agent-run-access'
import { workItemDependencies, workspaceDependencies } from './app-dependencies'
import {
  hasDirectoryDependentEnterpriseScope,
  readEnterpriseScopeDirectory,
  resolveEnterpriseDirectoryScopes,
} from './enterprise-access'
import { getTeamIssuesTableName } from './work-item-access'

/**
 * Largest number of runs of a Work Item's ID, newest first, that one AI cost check reads (ADR 0149).
 * Only the runs that recorded this Work Item's creation generation are counted, and a reused ID shares
 * the cap with the runs of the Work Items deleted before it, so older runs are not read at all and the
 * cost is a lower bound past this many runs.
 */
export const WORK_ITEM_AGENT_COST_MAX_RUNS = 1_000

/**
 * Usage pages past each run's first page that one check reads, across all of the Work Item's runs
 * (ADR 0149). The run cap bounds the queries, one per run. The pages past a run's first grow with the
 * length of its time range and with the member's other instances, whose rows share the range, so this
 * budget bounds them. A full page is 1 MB: about 1,700 usage rows of about 600 bytes, or 4.7 hours of
 * one instance and model at one row per 10 seconds. Twenty pages cover about 4 more days of one
 * instance and model, or a day of four. At an estimated 50 to 100 ms a page on the 512 MB API Lambda,
 * reading all of them one after another takes 1 to 2 seconds, well under the Lambda's 20 second
 * timeout. A check that spends the budget under the limit saves how far it read, and the next check
 * reads on from there.
 */
export const WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES = 20

/**
 * Milliseconds a run's report waits for the AI cost check that follows it, its writes included (ADR
 * 0149). The report has already committed, so past this the response goes out without the check, which
 * asks for no further page and gives up the count's reads in flight, well before the API Lambda's 20
 * second timeout. The response therefore waits at most this long, whatever the check goes on to do.
 * Writes the check sends near this deadline, the read of a new mark's recipients included, may still run
 * after the response; the check's own total budget ends its write waits at most 7 seconds after that
 * budget started. That bounds the waits, not the whole check: the settings read of a report replay
 * carries no deadline, so a check whose settings read is slow ends later, having read nothing under the
 * aborted deadline. The report's own work before the check lies outside all of these.
 */
export const WORK_ITEM_AGENT_COST_REPORT_CHECK_TIMEOUT_MS = 5_000

/**
 * Milliseconds a start, resume, or take over waits for its AI cost check (ADR 0149). Unlike the page
 * budget, which only bounds the pages past each run's first, this bounds the whole count: the run
 * listing and one page per run lie outside that budget, so a Work Item at the cap of
 * {@link WORK_ITEM_AGENT_COST_MAX_RUNS} runs sends 1,000 first-page queries, 100 after another at a
 * concurrency of ten, which at an estimated 50 to 100 ms a query take 5 to 10 seconds, plus 1 to 2
 * seconds to list the runs. It bounds the count's reads in flight as well, which is why it starts
 * before the first of them: a query the count is waiting on is given up here, so one slow read of the
 * count cannot push the answer past it. Reading who a newly placed mark tells, and the mark's write with
 * its notification, follow a count that reached the limit outside this deadline, and are waited for
 * together within {@link WORK_ITEM_AGENT_COST_CHECK_WRITE_TIMEOUT_MS}, so a refusal near the deadline
 * may be delayed by the waits of the writes that follow the count (the progress save and the mark, its
 * recipient read included). Past this the run is refused as still counting, with the progress of the
 * runs read saved, rather than left to the API Lambda's 20 second timeout, which would answer nothing
 * and save nothing. The writes lie outside the deadline, and {@link startCostCheckWriteWait} bounds them
 * with it in one total budget of 12 seconds, so they add at most one write wait rather than one each.
 * Each run whose range ended before the margin bound, which is the finish of a run the agent closed and
 * the earlier of the finish and the lease of one it did not, and which the check read to that end, is
 * saved as read, so the next check sends no query for it and the retries reach a verdict.
 *
 * The listing of the runs, which every retry repeats from the newest run, fits well inside this: a Work
 * Item at the run cap reads ten index pages of 100 runs one after another, and re-reads each page's runs
 * strongly with one `BatchGetItem` request of that page's 100 keys, so the whole listing sends 22
 * requests (ten index queries, ten batch reads, and the two reads of the newest run on the first page),
 * which at the same estimate take about 1 to 2 seconds. Re-read one run at a time, ten in flight, the
 * same 1,000 runs would take 100 rounds of reads on top of the index pages, about 5 to 11 seconds, and a
 * Work Item near the run cap could spend its whole deadline listing without ever reaching a verdict.
 * A listing that alone outlasted the deadline could not be helped by reading the runs it did list:
 * the cost is the sum over every run, so a check that cannot list them all can never answer `under`, and
 * the next listing starts from the newest run again.
 */
export const WORK_ITEM_AGENT_COST_START_CHECK_TIMEOUT_MS = 10_000

/**
 * Milliseconds the AI cost check waits for one of its writes: the saved reading progress, the Project
 * recorded with a mark already in effect, the announcement such a mark still owes, and a new mark
 * (ADR 0149). The count's reads under the check's
 * own deadline are bounded by it, which none of the writes carry, so without this one that never answers
 * would hold back the 503 of a start, resume, or take over until the API Lambda's 20 second timeout,
 * which answers nothing at all. A new mark is written with the notification that announces it, and
 * reading who it tells is waited for inside the same wait as that write, since that read follows the
 * deadline too: so the mark counts as one write however long its recipients take to read, and so does an
 * owed announcement, which reads the same recipients. One check sends
 * at most three writes, since the confirmation round saves the progress a second time and a check that
 * trusts a mark in effect reads no runs and so saves no progress, and
 * {@link startCostCheckWriteWait} narrows each wait to what is left of the check's total budget, so they
 * add at most this one wait to the check's deadline rather than one each. It is a wait, not a deadline:
 * the write is given no signal, so one this check stopped waiting for may still land, which is safe
 * because every one of them is conditional and holds only what was read, a mark that lands late carries
 * exactly the one notification of its transaction, and a write that lands on a row of another generation
 * also carries the condition check that the Work Item still carries the generation the check counted for,
 * which leaves both that write and the notification of a mark out. Two seconds leave the document client
 * room for its own retries of a throttled write, which a shorter wait would abandon.
 *
 * The manager's save of a limit and the view of a Work Item's cost run the same check and the same read
 * under no deadline and no total budget of their own, and wait for their writes the same way: their
 * Lambda has the same 20 second timeout, and a save whose mark landed late only shows the Work Item as
 * limited on the next read.
 */
export const WORK_ITEM_AGENT_COST_CHECK_WRITE_TIMEOUT_MS = 2_000

/** Runs read in one page of a Work Item's run history. */
const runPageSize = 100

/** Concurrent usage reads while a Work Item's cost is added up. */
const usageReadConcurrency = 10

/**
 * Concurrent reads of the manager rows of a Team's Projects, for a Work Item without a Project. Each
 * read goes over the Workspace's whole directory partition, so a Team with many Projects would otherwise
 * send one unbounded burst of them.
 */
const projectManagerReadConcurrency = 8

/**
 * Reads the creation generation of a Work Item from a canonical read of it (ADR 0149): the creation time
 * and the immutable key, which together name one creation under a reusable Work Item ID. Every route
 * that starts a run, reports on one, or lists the marked Work Items takes the generation from its own
 * canonical read this way, so the rows they write and compare all name it alike.
 *
 * @param issue - Work Item as a canonical read returned it.
 * @returns Its creation generation.
 */
export function readWorkItemGeneration(
  issue: Pick<TeamIssueResponseItem, 'createdAt' | 'key'>,
): WorkItemGeneration {
  return { createdAt: issue.createdAt, ...(issue.key === undefined ? {} : { key: issue.key }) }
}

/**
 * Builds the condition check on the canonical Work Item row that a cost write of one check is committed
 * with (ADR 0149).
 *
 * A check reads the Work Item once, before it counts, and a Work Item deleted and created again under
 * the same ID while the check runs leaves that generation stale. The mark and the progress rows of such
 * a check must not replace the successor's: the mark it read would be the successor's, which its
 * compare-and-set would then be allowed to replace, and the progress row it read carries the revision
 * its own save stands on. A mark that announces must not land on a successor's row at all, since the
 * announcement would tell the successor's assignee and managers of a limit its runs never reached. So
 * every mark that announces, and every write that could land on another generation's row, is sent as one
 * transaction with this check, which holds only while the Work Item still carries the generation the
 * check counted for. A failed check means the write never ran: the mark of a cost that reached the limit
 * is placed by the next check instead, and unsaved progress only leaves more to read.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @param generation - Generation the check is counting for.
 * @returns The condition check, for the store to commit with the write.
 */
function createCostCheckWorkItemGenerationFence(
  directoryId: string,
  teamId: string,
  workItemId: string,
  generation: WorkItemGeneration,
): AgentRunTransactItem {
  return createWorkItemGenerationConditionCheck(getTeamIssuesTableName(), directoryId, teamId, workItemId, generation)
}

/**
 * Tells whether a read of the check failed because the check's own deadline stopped it. Every store
 * read the check passes the signal to reports a stopped read as the signal's own reason, so a stop is
 * told apart from a failure of the read itself by identity, not by the name of an SDK error.
 *
 * @param error - Value the read threw.
 * @param signal - Deadline the read was given, if any.
 * @returns True when the deadline stopped the read.
 */
function isStoppedByDeadline(error: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && error === signal.reason
}

/**
 * Waits a bounded time for one write of a cost check past the reads of its count, with the read that
 * write needs included, as the read of a new mark's recipients is. A write carries no signal of its own,
 * so one this wait gave up on may still land later; every write of the check is conditional and holds
 * only what the check read, so a late one converges on the same row (ADR 0149).
 *
 * @param operation - The write in flight, with whatever read it waits for first.
 * @param timeoutMs - Milliseconds to wait for it.
 * @returns Its result once it answered in time, or that it did not.
 * @throws Whatever it rejected with, when it failed before the wait ran out.
 */
async function waitWithinCostCheckBudget<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<{ settled: true; value: T } | { settled: false }> {
  // The wait is given up before the operation is, so a failure that arrives after it would otherwise be
  // an unhandled rejection. The race still reports a failure that arrives before the wait ran out.
  void operation.catch((): undefined => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation.then((value): { settled: true; value: T } => ({ settled: true, value })),
      new Promise<{ settled: false }>((resolve) => {
        timer = setTimeout(() => resolve({ settled: false }), timeoutMs)
      }),
    ])
  } finally {
    // The wait ended, so no timer outlives the request.
    clearTimeout(timer)
  }
}

/**
 * How long a check's next write may be waited for, read anew before each of them, since the time left in
 * the check's total budget shrinks as they are sent.
 */
type CostCheckWriteWait = () => number

/**
 * Starts the total budget of one AI cost check, its reads and its writes together, and returns how long
 * each write may be waited for under it (ADR 0149). The budget is the check's read deadline plus one
 * write wait, measured from here, which is the moment the deadline starts: the reads under the deadline
 * end at the deadline at the latest, and the writes that follow are waited for only while the budget
 * lasts, so a check spends at most one full write wait past its deadline instead of one per write. A
 * write's wait covers the read it needs, as the read of a new mark's recipients is, so that read is
 * bounded here too. A start, resume, or take over therefore answers within 12 seconds of its first read,
 * since the deadline is carried to every one of its reads and the budget starts with the first of them.
 * After a report the budget ends those waits 7 seconds after it started, but it does not bound the whole
 * check: the settings read a report replay makes first carries no deadline, so a check whose settings
 * read is slow ends after those 7 seconds. The report's response is bounded on its own, by the 5 second
 * race of {@link checkWorkItemAgentCostLimitAfterReport}.
 *
 * This bounds the check alone, not the request around it. A start, resume, or take over authorizes the
 * caller and reads the Work Item and the settings before the check, and reads the run and commits after
 * it; a report authorizes, reads its run, and commits before the check. That work is not bounded here,
 * so a request whose work around the check was slow can still outlast the MCP's 15 second request
 * timeout. The budget only keeps the check itself from being the reason: a start that spends all 12
 * seconds leaves about 3 of those 15 for that work and the response, so the agent can tell a retryable
 * 503 from a 409 instead of losing the answer.
 *
 * @param timeoutMs - Milliseconds the check's reads under the deadline may take, the deadline started
 * with them.
 * @param writeTimeoutMs - Milliseconds one write may be waited for while the budget allows it.
 * @returns How long the next write may be waited for: that per-write wait, what is left of the budget,
 * or zero once it is spent, whichever is least.
 */
function startCostCheckWriteWait(timeoutMs: number, writeTimeoutMs: number): CostCheckWriteWait {
  const endsAt = Date.now() + timeoutMs + writeTimeoutMs
  return () => Math.max(0, Math.min(writeTimeoutMs, endsAt - Date.now()))
}

/** Deadline a check counts under: the signal its count's reads carry and the timer that fires it. */
type CostCheckDeadline = {
  /** Aborted once the deadline passes, with a reason the AWS SDK does not retry. */
  signal: AbortSignal
  /** Stops the timer once the work under the deadline ended, so no timer outlives the request. */
  clear: () => void
}

/**
 * Starts a check's deadline, aborted with a reason the AWS SDK treats as final rather than transient.
 *
 * `AbortSignal.timeout` aborts with a `TimeoutError`, which the SDK's abort error carries as its
 * `cause` and the retry classification reads through the cause chain as a transient failure. Each read
 * the deadline gave up was then retried to the SDK's three attempts: the retries reach no server, since
 * the request handler refuses a request whose signal is already aborted, but they add their backoff to
 * the answer and take 20 of the 500 units of the retry quota that the document client shares across the
 * Lambda container. A check that gave up ten reads at once, its read concurrency, took 200 of them, so a
 * third stopped check left the container with no retries for any request until later reads earned the
 * quota back. An `AbortController` aborted with no reason gives an `AbortError` with no transient cause,
 * which the SDK gives up on after its first attempt without touching the quota. The reason still
 * identifies the stop: every read reports it unchanged, so {@link isStoppedByDeadline} tells a stop from
 * a failure of the read itself.
 *
 * @param timeoutMs - Milliseconds the work under the deadline may take.
 * @returns The signal the reads carry and the clear of the timer behind it.
 */
function startCostCheckDeadline(timeoutMs: number): CostCheckDeadline {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  return { signal: controller.signal, clear: () => clearTimeout(timer) }
}

/**
 * Comparison of a Work Item's AI cost with its limit: no limit applies or the cost is under it, the
 * cost reached it and this check placed a new mark, the cost reached it and the mark was already
 * there, or the cost is not settled yet (`counting`): the cost read so far is under the limit but the
 * page budget or a deadline stopped the read before every run was read to its end, or the cost reached
 * the limit but the ranges of runs that had not finished kept narrowing, or a deadline stopped, while
 * it was being confirmed, or that cost stood on the open range of a run and the mark that fences the run
 * as still `active` was cancelled by that fence, failed, or outlasted its wait. A check that is still
 * counting saved how far it read, so the next check reads on from there.
 */
export type WorkItemAgentCostLimitCheck = 'under' | 'newly-reached' | 'reached' | 'counting'

/**
 * Result of one AI cost check (ADR 0149): how the cost compares with the limit, and what the ranges the
 * cost was added up over leave for the caller's commit to confirm.
 */
export type WorkItemAgentCostCheckResult = {
  /** How the cost compares with the limit. */
  check: WorkItemAgentCostLimitCheck
  /**
   * Exclusive end of the usage bucket range the cost was added up over for the Work Item's newest run,
   * while that run had not finished. Absent when every counted run had finished, whose range no longer
   * moves, when no run was counted at all, and when the check did not end `under` the limit, which binds
   * no commit of the caller's.
   */
  unfinishedRunCountedUntil?: string
}

/**
 * The Work Item a cost check is about: which creation generation of the ID it is, what a new mark
 * records, and whom it tells.
 */
export type WorkItemAgentCostSubject = {
  /** Work Item ID. */
  workItemId: string
  /**
   * Creation generation of the Work Item (ADR 0149). A Work Item created under the ID of a deleted one
   * is a different Work Item with no runs of its own, so every read and every conditional write of the
   * check names this generation: the predecessor's runs are left out of the count, its mark never
   * refuses this Work Item, and a mark placed here replaces it.
   */
  generation: WorkItemGeneration
  /** Project the Work Item is assigned to, recorded with a new mark; undefined when it has none. */
  projectId: string | undefined
  /** Member key of the Work Item's assignee, told of a new mark; undefined or empty when unassigned. */
  assigneeUserId: string | undefined
}

/** A Work Item's estimated AI cost, as far as one read went (ADR 0149). */
export type WorkItemAgentCostRead = {
  /**
   * Estimated cost in millionths of US dollars of the usage read, the saved progress of earlier reads
   * included: at least the limit once the read stopped there.
   */
  costMicroUsd: number
  /**
   * Whether the cost is not settled yet: the page budget or the caller's signal stopped the read under
   * the limit before every run was read to its end, or the cost reached the limit but the ranges of runs
   * that had not finished kept narrowing, or the signal stopped their confirmation. The read saved how far it
   * got, so the next read goes on from there.
   */
  unfinished: boolean
  /**
   * Whether the Work Item's ID has more than {@link WORK_ITEM_AGENT_COST_MAX_RUNS} runs, so the oldest
   * were not read. A Work Item whose ID was reused shares that cap with the runs of the Work Items
   * deleted before it, so its own oldest runs can go unread before it has that many of its own.
   */
  runCapReached: boolean
  /**
   * Exclusive end of the bucket range the cost was added up over for the newest run that had not
   * finished when it was listed, from {@link readUnfinishedRunCountedUntil}; absent when every run read
   * had finished, whose range no longer moves, when no run was read at all, and when a cost that
   * reached the limit was left unconfirmed, which binds no commit of the caller's.
   */
  unfinishedRunCountedUntil?: string
  /**
   * Runs the cost was added up for while they had not finished, newest first, from
   * {@link readCountedUnfinishedRunIds}; empty when every counted run had finished, whose range no
   * longer moves, when the runs that had finished reached the limit on their own, whose ranges no longer
   * move either, and when a cost that reached the limit was left unconfirmed, which marks nothing. A
   * mark of a cost that stands on an open range is committed with a condition check that each of these
   * runs is still `active`, so the ranges the mark stands on are the ranges the runs still hold
   * (ADR 0149). The runs are of no use to a read for display, which marks nothing either.
   */
  countedUnfinishedRunIds: readonly string[]
}

/** Route recorded as the source of the event that announces a new mark. */
const costLimitNotificationRoute = '/internal/agent-run-cost-limit'

/**
 * Normalizes a member key the way notification recipients are compared.
 *
 * @param memberKey - Member key.
 * @returns The trimmed, lower-case key.
 */
function normalizeMemberKey(memberKey: string): string {
  return memberKey.trim().toLowerCase()
}

/**
 * Permission the limit endpoint's PUT route requires on the Work Item besides a manager's standing, so
 * a manager is told only while their Enterprise role also lets them save the limit (ADR 0149).
 */
const costLimitWritePermissions: readonly EnterprisePermissionId[] = ['work-items.write']

/**
 * Reads the member keys of one Project's manager rows.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @returns The member keys; none for a Project archived meanwhile.
 */
async function readProjectManagerRowKeys(directoryId: string, teamId: string, projectId: string): Promise<string[]> {
  try {
    const { members } = await workspaceDependencies.projectDirectory.getProjectMembers(directoryId, projectId, teamId)
    return members.filter((member) => member.role === 'manager').map((member) => member.id)
  } catch (error) {
    if (error instanceof ProjectDataError && error.status === 404) return []
    throw error
  }
}

/**
 * Reads the managers of a Work Item's Project who may raise its limit (ADR 0105): its manager rows and
 * the members an Enterprise role makes its managers, Team-wide roles included. A member an Enterprise
 * role governs counts only while that role manages the Project and writes its Work Items, whatever their
 * manager row says. A manager row whose standing depends on sign-in groups is kept here; the
 * notification projection, which reads those groups, drops the member unless their role still manages
 * the Work Item.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @param snapshot - Enterprise state of the Workspace.
 * @returns Member keys.
 */
async function readProjectCostLimitManagerKeys(
  directoryId: string,
  teamId: string,
  projectId: string,
  snapshot: EnterpriseIdentitySnapshot,
): Promise<string[]> {
  const rowKeys = await readProjectManagerRowKeys(directoryId, teamId, projectId)
  return listEffectiveProjectManagerKeys(snapshot, teamId, projectId, rowKeys, { alsoRequired: costLimitWritePermissions })
}

/**
 * Reads the members whose manager rows on every Project of the Team let them raise the limit of a Work
 * Item without a Project. The limit endpoint accepts such a member only by their manager rows: a member
 * an Enterprise role governs needs `teams.manage` on the Team, however many Projects the role manages,
 * so their rows do not count. A row whose standing depends on sign-in groups is kept for the
 * notification projection to judge.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param snapshot - Enterprise state of the Workspace.
 * @returns Normalized member keys; none while the Team has no Project.
 */
async function readEveryProjectManagerRowKeys(
  directoryId: string,
  teamId: string,
  snapshot: EnterpriseIdentitySnapshot,
): Promise<string[]> {
  const projectIds = (await workspaceDependencies.projectDirectory.getProjectDirectory(directoryId, 'ja')).teams
    .find((team) => team.id === teamId)?.projects.map((project) => project.id) ?? []
  // Each Project's rows are read on its own, and each read goes over the whole directory partition, so
  // the reads are bounded instead of sent all at once.
  const rowSets = await mapInOrderWithConcurrency(projectIds, projectManagerReadConcurrency, async (projectId) =>
    new Set((await readProjectManagerRowKeys(directoryId, teamId, projectId)).map(normalizeMemberKey).filter((memberKey) => {
      const status = evaluateEnterpriseProjectManager(snapshot, memberKey, teamId, projectId)
      return status === 'not-governed' || status === 'unknown'
    })))
  const [first = new Set<string>(), ...others] = rowSets
  return [...first].filter((memberKey) => others.every((rowSet) => rowSet.has(memberKey)))
}

/**
 * Reads the Enterprise state the recipients are selected from, with every scope the current directory
 * decides already resolved: a legacy Project scope qualified by its unique owner Team, and an OrgUnit
 * scope replaced by the Team scopes of its subtree (ADR 0097). The selectors below, like the
 * authorization evaluator, match only Project and Team scopes, so without this an OrgUnit role that
 * manages the Team would select nobody while the limit endpoint, which resolves the scopes the same
 * way, lets that manager save the limit. The read carries no deadline signal, as the rest of reading
 * who a new mark tells does not; the check waits for it only within the wait of the mark's own write
 * (ADR 0149).
 *
 * @param directoryId - Workspace ID.
 * @returns The snapshot, with every directory-dependent scope resolved.
 */
async function readCostLimitEnterpriseSnapshot(directoryId: string): Promise<EnterpriseIdentitySnapshot> {
  const snapshot = await workspaceDependencies.enterpriseIdentity.read.getSnapshot(directoryId)
  const entries = [...snapshot.roleAssignments, ...snapshot.groupMappings]
  if (!hasDirectoryDependentEnterpriseScope(entries)) return snapshot
  const directory = await readEnterpriseScopeDirectory(workspaceDependencies.projectDirectory, directoryId, entries)
  return {
    ...snapshot,
    roleAssignments: resolveEnterpriseDirectoryScopes(snapshot.roleAssignments, directory),
    groupMappings: resolveEnterpriseDirectoryScopes(snapshot.groupMappings, directory),
  }
}

/**
 * Lists whom a new mark tells (ADR 0149): the Work Item's assignee, and the managers who may raise its
 * limit. For a Work Item in a Project they are the Project's managers, the Team's managers among them;
 * for a Work Item without a Project they are the members with a manager row on every Project of the
 * Team whom no Enterprise role governs. A member an Enterprise `teams.manage` grant at the Team makes
 * its manager may raise any Work Item's limit, so they are told in both cases, also while the Team has
 * no Project, and whether the grant names the Team itself or an OrgUnit above it
 * ({@link readCostLimitEnterpriseSnapshot}). An Enterprise manager is told only while their roles also write the Work Item on its own scope (the
 * Project when it has one), and for a Work Item without a Project also read the Team, as the limit endpoint requires. Workspace administrators are not told, so the Workspace is not flooded.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItem - Work Item that reached its limit.
 * @returns Member keys without blanks or repeats.
 */
async function readWorkItemCostLimitRecipients(directoryId: string, teamId: string, workItem: WorkItemAgentCostSubject): Promise<string[]> {
  const snapshot = await readCostLimitEnterpriseSnapshot(directoryId)
  const managers = workItem.projectId !== undefined
    ? await readProjectCostLimitManagerKeys(directoryId, teamId, workItem.projectId, snapshot)
    : await readEveryProjectManagerRowKeys(directoryId, teamId, snapshot)
  // The limit endpoint checks `teams.manage` on the Team but writing on the Work Item's own scope, so a
  // Project-scoped write grant counts for a Work Item in that Project. Without a Project the endpoint can
  // open the Work Item only through `teams.read` on the Team.
  const teamManagers = listEnterpriseTeamManagerKeys(snapshot, teamId, workItem.projectId !== undefined
    ? { alsoRequired: costLimitWritePermissions, alsoRequiredOnProjectId: workItem.projectId }
    : { alsoRequired: [...costLimitWritePermissions, 'teams.read'] })
  return [...new Set([workItem.assigneeUserId ?? '', ...managers, ...teamManagers].map(normalizeMemberKey))]
    .filter((memberKey) => memberKey !== '')
}

/**
 * Builds the event that tells the assignee and the managers that a Work Item reached its AI cost
 * limit (ADR 0149). It commits only with the new mark, so each mark is announced once. It holds no
 * amount, and no amount feeds its idempotency key: recipients read the event ID derived from the key.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItem - Work Item that reached its limit.
 * @param markedAt - Time of the finding, as the mark records it, which names the event: an announcement
 * the mark owed is written later from the time read back from the row, so the retry carries the key of
 * the announcement it stands in for and can never add a second event.
 * @returns The event write, or undefined when auditing is not configured or nobody is told.
 */
async function createWorkItemCostLimitNotificationPut(
  directoryId: string,
  teamId: string,
  workItem: WorkItemAgentCostSubject,
  markedAt: string,
): Promise<AgentRunTransactItem | undefined> {
  const auditTableName = getConfiguredAuditTableName()
  if (auditTableName === undefined) return undefined
  const recipients = await readWorkItemCostLimitRecipients(directoryId, teamId, workItem)
  if (recipients.length === 0) return undefined
  // The mark's own time names it, as the event's time shows; the hash only bounds the key's length. A
  // second mark of the Work Item in the same millisecond would reuse the key, so its event write fails
  // and cancels that mark, and the next check places it.
  const markKey = createHash('sha256').update(`${teamId}\0${workItem.workItemId}\0${markedAt}`).digest('hex')
  const context = createMutationAuditContext({
    workspaceId: directoryId,
    actor: { id: 'system:agent-run-cost-limit', kind: 'system', displayName: 'Mukuroji agent cost limit' },
    idempotencyKey: `agent-run-cost-limit:${markKey}`,
    occurredAt: markedAt,
    request: { method: 'SYSTEM', path: costLimitNotificationRoute, body: { teamId, workItemId: workItem.workItemId } },
    source: { kind: 'system', method: 'SYSTEM', route: costLimitNotificationRoute },
  })
  return createMutationAuditEventPut(auditTableName, context, {
    directoryId,
    eventType: 'agent-run.cost-limit-reached',
    entityType: 'work-item-cost-limit',
    entityId: `team/${teamId}/work-item-cost-limit/${workItem.workItemId}`,
    action: 'cost-limit-reached',
    summary: 'The Work Item reached its AI cost limit, so no new Agent Run starts on it until a manager raises the limit.',
    changes: [],
    metadata: {
      adapter: 'agent-run',
      teamId,
      issueId: workItem.workItemId,
      deepLink: createTeamIssueDeepLink(teamId, workItem.workItemId),
      ...createWorkItemCostLimitNotificationMetadata(recipients, workItem.projectId),
    },
  })
}

/**
 * Places a new mark together with the event that announces it, and with the condition check that fences
 * the Work Item's generation. Telling people must not decide whether the Work Item is limited, so a
 * recipient read that failed does not keep the mark from being placed: the mark is committed on its own,
 * recording that it still owes its announcement, and the next check that finds it in effect reads the
 * recipients again and announces it ({@link announceOwedWorkItemCostLimitMark}). The Work Item is
 * therefore limited, refused, and shown as limited from the moment the cost reached the limit, whether or
 * not anyone could be told, which is how it was before a mark announced anything at all. The failed read
 * is logged as a warning without any amount.
 *
 * A write that fails commits nothing, as it always has. Nothing was read of the condition checks the
 * transaction carried either, so the caller answers from the ranges it added the cost up over: a cost that
 * stands only on ranges which can no longer move is settled without the write, and the next check finds
 * the cost again and retries both. The caller waits a bounded time for the read and the write together
 * ({@link WORK_ITEM_AGENT_COST_CHECK_WRITE_TIMEOUT_MS}) and answers without them past it; one that lands
 * after that wait still commits the mark with its single notification. A recipient read that never
 * answers is given up with that wait, so it leaves neither mark nor notification, and the next check
 * places both.
 *
 * The write is the store's compare-and-set on the generation the caller read from the row, so a mark
 * that replaces a predecessor's counts as new and is
 * announced like any other: the Work Item under the ID is a different one, and nobody was told that this
 * one reached its limit (ADR 0149). A transaction the Work Item's generation check cancelled wrote
 * neither the mark nor its notification, so the successor's assignee and managers are never told of a
 * limit its runs never reached.
 *
 * Every transaction that announces a mark commits with that check, not only one that replaces another
 * generation's mark: a check of a Work Item deleted and created again under the same ID reads the
 * successor's row, and when that row carries no mark, or the check's own generation, the mark's own
 * condition holds on it, so without the check the announcement would reach the successor's assignee and
 * managers (ADR 0149, decisions 4 and 6). A mark that announces nothing, in a deploy without an audit
 * table or when nobody is to be told, stays the single conditional update it was, as long as it replaces
 * no other generation's mark and fences no run either: it can land on a successor's row only as a mark of
 * another generation, which limits nobody, is left out of `costLimitedWorkItemIds`, and the
 * successor's own check replaces.
 *
 * The runs the cost was added up for while they had not finished are fenced in the same transaction, so a
 * run closed before its lease while the mark was being written leaves out the mark and its announcement
 * alike: nobody is told of a limit the narrower ranges may not reach, and the next check counts again
 * (ADR 0149). A cost the runs that had already finished reached the limit with on their own is reported
 * with no such run, so its transaction fences none: the narrower range of a run closing while it is
 * written holds no cost the limit needs, the mark stands, and the announcement goes out with it.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItem - Work Item that reached its limit, with its creation generation.
 * @param expectedGeneration - Generation of the mark the caller read, or undefined when it read
 * no row or a row without a mark.
 * @param limitMicroUsd - Effective limit the cost reached.
 * @param now - Time of the finding.
 * @param workItemGenerationCheck - Condition check on the canonical Work Item row, committed with every
 * mark that announces and with every mark that replaces another generation's.
 * @param countedUnfinishedRunIds - Runs the cost was added up for while they had not finished, each of
 * which the mark requires to be `active` still; the caller bounds them by
 * {@link WORK_ITEM_AGENT_COST_MARK_MAX_ACTIVE_RUN_CHECKS}.
 * @param correlationId - Correlation ID of the request, logged with a warning about the mark.
 * @returns How the write ended, or undefined when the transaction failed. The caller answers for a failed
 * transaction from the ranges alone, since nothing was committed and no condition check was read:
 * `rejected` is left to mean the mark row's own condition, a mark of at least this limit already in
 * effect. `active-run-not-confirmed` is reported unchanged, since that cost is not settled at all.
 */
async function markAndAnnounceWorkItemCostLimit(
  directoryId: string,
  teamId: string,
  workItem: WorkItemAgentCostSubject,
  expectedGeneration: WorkItemGeneration | undefined,
  limitMicroUsd: number,
  now: Date,
  workItemGenerationCheck: AgentRunTransactItem,
  countedUnfinishedRunIds: readonly string[],
  correlationId: string | undefined,
): Promise<WorkItemAgentCostMarkResult | undefined> {
  let announcement: AgentRunTransactItem | undefined
  let announcementPending = false
  try {
    announcement = await createWorkItemCostLimitNotificationPut(directoryId, teamId, workItem, now.toISOString())
  } catch (error) {
    // Whether anyone can be told must not decide whether the Work Item is limited, so the mark is placed
    // all the same and records that its announcement is still owed. A failed read is logged without any
    // amount, as a failed write is.
    console.warn('The recipients of a Work Item AI cost limit mark could not be read, so the mark owes its notification.', {
      correlationId, errorName: error instanceof Error ? error.name : typeof error,
    })
    announcementPending = true
  }
  try {
    const replacesAnotherGeneration = expectedGeneration !== undefined &&
      !isSameWorkItemGeneration(expectedGeneration, workItem.generation)
    const fenced = announcement !== undefined || replacesAnotherGeneration
    return await workItemDependencies.agentRuns.markWorkItemCostLimitReached(
      directoryId, teamId, workItem.workItemId, workItem.generation, expectedGeneration, workItem.projectId,
      limitMicroUsd, now, fenced ? workItemGenerationCheck : undefined,
      announcement === undefined ? [] : [announcement],
      countedUnfinishedRunIds,
      announcementPending,
    )
  } catch (error) {
    // A write that failed, as a throttled one does, is logged rather than failing the check; only the
    // reads the verdict rests on do that. Nothing was committed and none of the transaction's condition
    // checks was read, so this is reported apart from the cancellations: the caller settles the cost from
    // the ranges it counted over, and the next check places the mark with its announcement.
    console.warn('The Work Item AI cost limit mark and its notification could not be written.', {
      correlationId, errorName: error instanceof Error ? error.name : typeof error,
    })
    return undefined
  }
}

/**
 * Announces a mark that was placed owing its announcement, because the check that placed it could not
 * read whom to tell (ADR 0149). The recipients are read again and the event is committed with the
 * clearing of what the mark owes, in one transaction conditional on the row still carrying that very
 * mark, so the mark is announced at most once however many checks find it owing: whichever of them
 * clears the flag writes the event. The event's idempotency key comes from the mark the row records, not
 * from this check's own time, so a retry can never add a second event either.
 *
 * The transaction carries the condition check on the canonical Work Item row, as a mark that announces
 * does, so a Work Item deleted and created again under the same ID since the mark was placed leaves its
 * successor's assignee and managers untold (ADR 0149, decisions 4 and 6). A mark that turns out to tell
 * nobody, in a deploy without an audit table or once its recipients are gone, gives up what it owes with a
 * single conditional update and no event, so no later check reads the recipients again for it.
 *
 * Nothing here decides the caller's answer: the mark already does. A read or a write that failed is
 * logged as a warning without any amount, leaves what the mark owes in place, and is retried by the next
 * check that finds the mark in effect. A write the caller stopped waiting for may still land, with the
 * one event its transaction carries.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItem - Work Item whose mark is in effect, with its creation generation, its Project, and the
 * assignee the announcement tells.
 * @param reachedLimitMicroUsd - Limit of the mark as the check read it.
 * @param reachedAt - Time of the mark as the check read it, which names its event.
 * @param correlationId - Correlation ID of the request, logged with a warning about the announcement.
 * @returns Resolves once the announcement was committed, found no longer owed, or failed.
 */
async function announceOwedWorkItemCostLimitMark(
  directoryId: string,
  teamId: string,
  workItem: WorkItemAgentCostSubject,
  reachedLimitMicroUsd: number,
  reachedAt: string,
  correlationId: string | undefined,
): Promise<void> {
  try {
    const announcement = await createWorkItemCostLimitNotificationPut(directoryId, teamId, workItem, reachedAt)
    const announced = await workItemDependencies.agentRuns.announceWorkItemCostLimitMark(
      directoryId, teamId, workItem.workItemId, workItem.generation, reachedLimitMicroUsd, reachedAt,
      announcement === undefined ? undefined : createCostCheckWorkItemGenerationFence(directoryId, teamId, workItem.workItemId, workItem.generation),
      announcement === undefined ? [] : [announcement],
    )
    if (announced === 'generation-not-confirmed') {
      // The Work Item the mark was placed on was deleted while this check ran, so its successor's
      // assignee and managers are not told of a limit its runs never reached. The mark stays as it is:
      // it limits nobody under the successor's generation, and the successor's own check replaces it.
      console.warn('The owed notification of a Work Item AI cost limit mark was not written, since the Work Item no longer carries the generation the mark names.', { correlationId })
    }
  } catch (error) {
    console.warn('The owed notification of a Work Item AI cost limit mark could not be written.', {
      correlationId, errorName: error instanceof Error ? error.name : typeof error,
    })
  }
}

/**
 * Lists a Work Item's newest runs that are its own, out of the newest
 * {@link WORK_ITEM_AGENT_COST_MAX_RUNS} runs of its ID.
 *
 * A Work Item ID is reusable: the Public API deletes the canonical row outright, and every create
 * derives its ID from a caller's idempotency key or a Triage Entry, so a create sent after the delete
 * makes a new Work Item under the ID the old one had. The runs of the old one are not deleted with it,
 * so they stay in this Work Item's run index. They belong to a Work Item nobody can read any more, and
 * their cost is not this one's, so they are left out, told apart by the creation generation each run
 * recorded when it started (ADR 0149).
 *
 * The listing is not stopped at the first run that started before this Work Item was created. A run's
 * start and the Work Item's creation are stamped by two Lambdas, so a run of this Work Item whose clock
 * ran behind can carry an earlier start than the creation, and stopping there would leave that run and
 * every older run of this Work Item uncounted. The cap on the runs the listing reads bounds it instead,
 * which also bounds the predecessors it reads past: a Work Item whose ID was reused shares that cap with
 * the runs of the deleted Work Items, so past the cap its cost is a lower bound, as it is for any Work
 * Item with more runs than the cap.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @param generation - Creation generation of the Work Item; a run that recorded another generation is
 * another Work Item's.
 * @param signal - Stops the listing before its next page once aborted, and the page in flight with it.
 * @returns The Work Item's own runs, newest first, and whether the run cap stopped the listing before
 * the oldest runs of the ID, which may leave older runs of its own unread.
 * @throws The signal's reason once it is aborted, since a partial listing would drop the progress of
 * the runs it left out.
 */
async function listCostedWorkItemRuns(
  directoryId: string,
  teamId: string,
  workItemId: string,
  generation: WorkItemGeneration,
  signal: AbortSignal | undefined,
): Promise<{
  /** The newest runs, newest first. */
  runs: StoredAgentRun[]
  /** Whether the Work Item has older runs past the run cap. */
  runCapReached: boolean
}> {
  const runs: StoredAgentRun[] = []
  let listed = 0
  let cursor: string | undefined
  do {
    signal?.throwIfAborted()
    const page = await workItemDependencies.agentRuns.listWorkItemRuns(
      directoryId, teamId, workItemId, cursor, Math.min(runPageSize, WORK_ITEM_AGENT_COST_MAX_RUNS - listed), signal,
    )
    for (const run of page.runs) {
      listed += 1
      if (isSameWorkItemGeneration(run.workItemGeneration, generation)) runs.push(run)
    }
    cursor = page.nextCursor
  } while (cursor !== undefined && listed < WORK_ITEM_AGENT_COST_MAX_RUNS)
  // A cursor left over means the run cap stopped the listing before the oldest runs of the ID, which a
  // Work Item whose ID was reused shares with the runs of the Work Items deleted before it.
  return { runs, runCapReached: cursor !== undefined }
}

/**
 * Reads the estimated AI cost of a Work Item's newest {@link WORK_ITEM_AGENT_COST_MAX_RUNS} runs, up to
 * a limit, and confirms a cost that reached it. A run that has not finished is read to its lease, so a
 * run that finished before its lease ran out, after it was listed, was read past its end, into the usage
 * of its member's next run of the same instance, which may be on another Work Item. When the cost
 * reached the limit, the runs are listed again; if the range of a run that had not finished then ends
 * earlier now, the cost is added up once more from the new ranges. If a range narrowed again, or the
 * signal stopped the confirmation, the reading is not trusted and the read is unfinished. A range that
 * only grew, as a heartbeat that renewed a lease makes it, needs no second reading: the cost read under
 * the shorter range already reached the limit. A cost under the limit needs no confirmation either,
 * since a range read too long only adds cost; a read for display, with no limit, is never confirmed and
 * may show such usage until the run's finish is listed.
 *
 * The confirmation leaves a window of its own: a run can close before its lease after the runs were
 * listed again and before the mark is committed. So the runs whose ranges the cost stands on are
 * reported with it, and the mark is committed with a condition check that each of them is still `active`
 * ({@link markWorkItemAgentCostLimitWhenReached}).
 *
 * None of that applies to a cost the runs that had already finished reached the limit with on their own.
 * Their rows no longer change, so each of their ranges stays what it was read over, and a run that closes
 * narrows its own range alone: the cost of the finished runs cannot fall below the limit again. Such a
 * cost stands on no open range, so the confirmation is skipped, no run is reported with it, and the mark
 * fences none. A read for display sets no limit, so no cost of its reaches one: it reports the open run
 * with the whole cost read, as it always has.
 *
 * Saved progress stays consistent with a range that later ended: a checkpoint holds only the cost of
 * the rows it covers, and one whose bucket falls outside the run's range, a checkpoint that covered a
 * range ending elsewhere included, is dropped, so the run is read from its start.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @param generation - Creation generation of the Work Item, which bounds the runs that are its own.
 * @param limitMicroUsd - Limit the cost is compared with; no page is read once the cost reached it.
 * `Number.POSITIVE_INFINITY` reads as far as the run cap and the page budget allow, for display.
 * @param now - Time of the read, which places the checkpoints and is recorded with the saved progress.
 * @param signal - Once aborted, no further page and no further late usage sequence is read, as when the
 * page budget is spent, and the reads in flight are given up as well. A read for display passes none.
 * @param writeWait - How long each addition waits for its saved progress before it answers without it,
 * under the check's total budget. A caller that starts no budget of its own, a read for display
 * included, waits {@link WORK_ITEM_AGENT_COST_CHECK_WRITE_TIMEOUT_MS} for each save.
 * @param correlationId - Correlation ID of the request, logged with a warning of the read.
 * @returns The cost read, whether it is not settled yet, whether the run cap left runs unread, the
 * end of the range the cost was added up over for a run that had not finished, from
 * {@link readUnfinishedRunCountedUntil}, and the runs whose ranges can still move, from
 * {@link readCountedUnfinishedRunIds}, which are left out once the runs that had finished reached the
 * limit on their own.
 * @throws The signal's reason when it stopped the listing of the runs or the read of the saved
 * progress, which the caller answers for; a page read or a late usage sequence read the signal stopped
 * only leaves the read unfinished.
 */
export async function readWorkItemAgentCost(
  directoryId: string,
  teamId: string,
  workItemId: string,
  generation: WorkItemGeneration,
  limitMicroUsd: number,
  now: Date,
  signal?: AbortSignal,
  writeWait: CostCheckWriteWait = () => WORK_ITEM_AGENT_COST_CHECK_WRITE_TIMEOUT_MS,
  correlationId?: string,
): Promise<WorkItemAgentCostRead> {
  let listing = await listCostedWorkItemRuns(directoryId, teamId, workItemId, generation, signal)
  // Both additions share one page budget, so a confirmed read reads no more pages than any other.
  const budget = { followUpPagesLeft: WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES }
  for (let confirmations = 0; ; confirmations += 1) {
    const { reachedWithoutUnfinishedRuns, ...read } = await addUpWorkItemAgentCost(
      directoryId, teamId, workItemId, generation, listing.runs, limitMicroUsd, now, budget, signal, writeWait,
      correlationId,
    )
    const { runCapReached } = listing
    // The ranges this cost was added up over are what a caller's commit must still find, so the end of
    // the one range that can still move is reported with the cost.
    const until = readUnfinishedRunCountedUntil(listing.runs)
    // The ranges that can still move are also what a mark of this cost stands on, so the runs they
    // belong to are reported with it.
    const countedUnfinishedRunIds = readCountedUnfinishedRunIds(listing.runs)
    // Every run had finished, so no range the cost was added up over moves again and none needs confirming.
    if (until === undefined) return { ...read, runCapReached, countedUnfinishedRunIds }
    if (read.costMicroUsd < limitMicroUsd) {
      return { ...read, runCapReached, unfinishedRunCountedUntil: until, countedUnfinishedRunIds }
    }
    // The runs that had finished reached the limit on their own, so the ranges that can still move hold
    // no cost the verdict needs: the cost stands whatever those runs do next. No run is reported with it,
    // so a mark of it fences none and is settled before it is written.
    if (reachedWithoutUnfinishedRuns) {
      return { ...read, runCapReached, unfinishedRunCountedUntil: until, countedUnfinishedRunIds: [] }
    }
    if (signal?.aborted === true) {
      return { costMicroUsd: read.costMicroUsd, unfinished: true, runCapReached, countedUnfinishedRunIds: [] }
    }
    const listed = await listCostedWorkItemRuns(directoryId, teamId, workItemId, generation, signal)
    if (!hasNarrowedUnfinishedRunRange(listing.runs, listed.runs)) {
      return { ...read, runCapReached, unfinishedRunCountedUntil: until, countedUnfinishedRunIds }
    }
    if (confirmations > 0) {
      return {
        costMicroUsd: read.costMicroUsd, unfinished: true, runCapReached: listed.runCapReached,
        countedUnfinishedRunIds: [],
      }
    }
    listing = listed
  }
}

/**
 * Reads the runs a cost was added up for while they had not finished (ADR 0149), whose ranges therefore
 * end at the lease each of them held then. A run closed before its lease after it was counted holds a
 * shorter range, which may leave out usage the cost counted, so a mark of that cost is committed with a
 * condition check that each of these runs is still `active`.
 *
 * @param runs - The Work Item's own runs, newest first, as the cost was added up from them.
 * @returns The IDs of those runs, newest first; empty when every counted run had finished.
 */
function readCountedUnfinishedRunIds(runs: readonly StoredAgentRun[]): string[] {
  return runs.filter((run) => run.finishedAt === undefined).map((run) => run.runId)
}

/**
 * Reads the end of the bucket range a cost was added up over for the newest run that had not finished
 * when it was listed (ADR 0149). A Work Item holds one claim, so only its newest run can still be open,
 * and an open run's range ends at the lease it held then: a finish the agent records past that lease
 * moves the end later, over usage already stored that no page of the count read. A caller whose commit
 * adopts that run must therefore refuse it once the run's range ends later than this.
 *
 * @param runs - The Work Item's own runs, newest first, as the cost was added up from them.
 * @returns The exclusive end bucket start of the newest unfinished run's range, or undefined when every
 * listed run had finished, whose range no longer moves.
 */
function readUnfinishedRunCountedUntil(runs: readonly StoredAgentRun[]): string | undefined {
  const unfinished = runs.find((run) => run.finishedAt === undefined)
  return unfinished === undefined ? undefined : workItemAgentCostRunBucketRange(unfinished).until
}

/**
 * Tells whether a run that had not finished when it was listed now holds a shorter range, so the cost
 * added up from the range it had then may hold rows that are no longer the run's.
 *
 * @param before - Runs as the cost was added up from them.
 * @param after - The same Work Item's runs listed again.
 * @returns True when a run listed as unfinished is missing from the new listing or its range starts
 * elsewhere or ends earlier; false for a range that only grew, which adds cost rather than removing it.
 */
function hasNarrowedUnfinishedRunRange(before: StoredAgentRun[], after: StoredAgentRun[]): boolean {
  const ranges = new Map(after.map((run) => [run.runId, workItemAgentCostRunBucketRange(run)]))
  return before.some((run) => {
    if (run.finishedAt !== undefined) return false
    const range = ranges.get(run.runId)
    if (range === undefined) return true
    const read = workItemAgentCostRunBucketRange(run)
    return range.from !== read.from || range.until < read.until
  })
}

/**
 * What one addition of a Work Item's AI cost found (ADR 0149): the cost read, whether the read stopped
 * under the limit before every run was read to its end, and whether the runs that had already finished
 * reached the limit on their own.
 */
type WorkItemAgentCostAddUpResult =
  Omit<WorkItemAgentCostRead, 'runCapReached' | 'unfinishedRunCountedUntil' | 'countedUnfinishedRunIds'> & {
    /**
     * True once the cost of the runs that had finished when they were listed reached the limit without
     * any share of a run that had not. A finished run's row no longer changes, so its range stays the one
     * the cost was read over and that cost cannot fall below the limit again: the verdict is settled
     * before any mark is written, and no open run needs fencing. A run whose pages were not read, because
     * the total had reached the limit before them, still adds the cost its checkpoint holds, so the reads
     * stopping never keeps a finished run's saved cost out of this subtotal. False while the cost read is
     * under the limit without a run that had not finished, the reads the budget or the deadline stopped included,
     * which only leaves more of them for the next read, and false for a read for display, whose limit no
     * cost reaches.
     */
    reachedWithoutUnfinishedRuns: boolean
  }

/**
 * Adds up the estimated AI cost of a Work Item's listed runs, up to a limit. Each run's usage is
 * attributed like the Work Item's run list (ADR 0061), but over
 * {@link workItemAgentCostRunBucketRange}, which always holds the run's first bucket, and not stopped at
 * the run list's bucket bound, which would leave out the newest usage of a long or resumed run, and
 * ended at the lease of a run that has not finished, so that no range holds the usage of a later run of
 * the same member and instance on another Work Item. A run's range holds the rows of all of its member's
 * instances, so the reads stop once the cost reaches the limit or once
 * {@link WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES} pages past the runs' first pages were read.
 *
 * Each run's read starts where the saved progress of earlier reads left it, and the run's checkpoint
 * moves to the last row of each page once every bucket before it ended
 * `WORK_ITEM_AGENT_COST_CHECKPOINT_MARGIN_MINUTES` before the read, so a read that the budget
 * stopped leaves the next one less to read. A run read to the end of a range whose buckets all ended
 * before that margin leaves its checkpoint at the range's exclusive end, holding the run's whole cost,
 * and the next read counts that cost without reading a page of the run: a Work Item with more runs than
 * one read covers, whose runs each fit in one page, still reaches a verdict over the retries of its
 * checks. A run that is still being worked on never leaves such a checkpoint, since its range ends at a
 * lease that has not run out yet, and one that goes on after a quiet spell is read again from its
 * checkpoint once its renewed lease moves the range's end.
 *
 * Before any page, it reads the late usage sequence of each member of the runs; a saved
 * checkpoint taken under another sequence may have missed usage stored late into a bucket before it, so
 * it is dropped and its run is read from its start. Checkpoints this read keeps carry the sequence it
 * read first, so a late write that lands while it reads drops them next time. Newer rows are read again
 * every time, since telemetry within the margin still arrives there and other instances with fast clocks
 * write ahead. A signal that aborts stops the sequence reads like the page reads, and the runs of a
 * member whose sequence was not read are left unread, which leaves the read unfinished.
 *
 * A page's last row ends inside its bucket, and the checkpoint keeps that row's sort key when the bucket
 * started before the margin bound, so the next read starts after it and a bucket with more rows than one
 * read covers is passed a page at a time. A write into such a bucket, which could change a row the
 * checkpoint passed, is stored late and raises the member's sequence, which drops the checkpoint. The
 * checkpoint falls back to the bucket's own start, whose rows are read again, for the bucket at the bound
 * itself and for a sort key too long to keep the progress row within DynamoDB's item limit. A read that
 * moved a checkpoint, a read the signal cut short included, saves the progress of every run in one row,
 * whether it checks a limit or shows the cost, and the bounded size of a checkpoint keeps the row within
 * that limit: each checkpoint holds the cost of the rows it covers, so reads with different limits share
 * it. The progress only saves reading, so a save that fails is logged and the read's result stands. The
 * save is given no deadline of its own, since a write given up in flight leaves it unclear whether it
 * landed, but the read waits only {@link WORK_ITEM_AGENT_COST_CHECK_WRITE_TIMEOUT_MS} for it, and no
 * longer than the check's total budget leaves, and then answers without it, so a save that never answers
 * cannot hold the read past that budget. A save the read stopped waiting for may still land, with the
 * same checkpoints it was given, so a read the deadline stopped still records how far it got. The amount
 * is for a caller who may see the Work Item's whole cost (ADR 0111).
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @param generation - Creation generation of the Work Item, saved with the progress. Progress saved for
 * another generation of the same ID holds the checkpoints of a Work Item that was deleted, so its
 * checkpoints are not read; its revision is, so this check's save replaces the row, but only in one
 * transaction with a condition check that the Work Item still carries this generation
 * ({@link createCostCheckWorkItemGenerationFence}).
 * @param runs - The Work Item's newest runs, newest first.
 * @param limitMicroUsd - Limit the cost is compared with; no page is read once the cost reached it.
 * @param now - Time of the read, which places the checkpoints and is recorded with the saved progress.
 * @param budget - Pages past the runs' first pages the read may still read, used up as they are read.
 * @param signal - Once aborted, no further page and no further late usage sequence is read, as when the
 * page budget is spent, and the reads in flight are given up as well, so the read does not wait for a
 * slow query before it saves its progress and answers.
 * @param writeWait - How long the read waits for the saved progress, under the check's total budget,
 * before it answers without it.
 * @param correlationId - Correlation ID of the request, logged with a warning about the saved progress.
 * @returns The cost read, whether the page budget or the signal stopped the read under the limit, and
 * whether the runs that had already finished reached the limit on their own.
 */
async function addUpWorkItemAgentCost(
  directoryId: string,
  teamId: string,
  workItemId: string,
  generation: WorkItemGeneration,
  runs: StoredAgentRun[],
  limitMicroUsd: number,
  now: Date,
  budget: { followUpPagesLeft: number },
  signal: AbortSignal | undefined,
  writeWait: CostCheckWriteWait,
  correlationId: string | undefined,
): Promise<WorkItemAgentCostAddUpResult> {
  const store = workItemDependencies.agentRuns
  const progress = await store.getWorkItemCostReadProgress(directoryId, teamId, workItemId, signal)
  // Progress saved for another creation generation of this ID covers the runs of a Work Item that was
  // deleted, none of which this one is charged for, so none of its checkpoints is read. Its revision is
  // still the one this check's save must replace.
  const ownProgress = progress !== undefined && isSameWorkItemGeneration(progress.workItemGeneration, generation)
    ? progress
    : undefined
  const saved = new Map(ownProgress?.runs.map((checkpoint) => [checkpoint.runId, checkpoint]))
  /**
   * Tells whether the signal stopped the read, looked at anew before each request since it aborts while
   * the requests are made.
   *
   * @returns True once the signal is aborted.
   */
  const aborted = (): boolean => signal?.aborted === true
  // Read before any page, so usage stored late while the pages are read raises the sequence past the
  // one the new checkpoints carry. Past the deadline no sequence is asked for either, and a run whose
  // member's sequence is missing is left unread: a checkpoint cannot be judged without it, and a
  // sequence taken for zero would keep checkpoints the next read must drop.
  const members = [...new Set(runs.map((run) => run.assigneeUserId))]
  const memberSequences = await mapInOrderWithConcurrency(members, usageReadConcurrency, async (memberKey) => {
    if (aborted()) return undefined
    // The deadline also gives up the read in flight, which leaves the member's runs unread like one
    // whose sequence was never asked for, instead of holding the answer back until the read ends.
    return await workItemDependencies.agentRunUsage.readLateUsageSequence(directoryId, memberKey, signal)
      .catch((error: unknown): undefined => {
        if (isStoppedByDeadline(error, signal)) return undefined
        throw error
      })
  })
  const lateUsageSequences = new Map(members.flatMap((memberKey, index) => {
    const sequence = memberSequences[index]
    return sequence === undefined ? [] : [[memberKey, sequence] as const]
  }))
  // Every bucket that starts before this one ended at least the margin before the read, so a
  // checkpoint may move to a bucket up to this one.
  const settledBefore = workItemAgentCostCheckpointBound(now)
  // Shared by the concurrent run reads; each looks at them before it asks for another page.
  let costMicroUsd = 0
  // The part of that cost read for runs that had already finished, whose rows and ranges no longer move.
  let finishedCostMicroUsd = 0
  let stoppedBeforeEnd = false
  /**
   * Counts a cost read for one run, and keeps the part of it that a run closing can no longer change:
   * a finished run's range is the one its own row records, and it is read over that range alone.
   *
   * @param run - Run the cost was read for.
   * @param addedMicroUsd - Cost read for it.
   */
  const countCost = (run: StoredAgentRun, addedMicroUsd: number): void => {
    costMicroUsd += addedMicroUsd
    if (run.finishedAt !== undefined) finishedCostMicroUsd += addedMicroUsd
  }
  const checkpoints = await mapInOrderWithConcurrency(runs, usageReadConcurrency, async (run) => {
    const previous = saved.get(run.runId)
    const lateUsageSequence = lateUsageSequences.get(run.assigneeUserId)
    if (lateUsageSequence === undefined) {
      // The signal stopped the read before this member's sequence was read, so no row of the run is
      // counted and its saved checkpoint is kept as it stands.
      stoppedBeforeEnd = true
      return previous
    }
    const range = workItemAgentCostRunBucketRange(run)
    // A run closed after it was read may end before its checkpoint, and usage stored late may lie before
    // it; then it is read from the start. A checkpoint at the range's own end holds the whole run, so it
    // is kept only while the run still ends there.
    let checkpoint = previous !== undefined && previous.lateUsageSequence === lateUsageSequence &&
      previous.bucketStart >= range.from &&
      (previous.bucketStart < range.until || coversWorkItemAgentCostRunRange(previous, range))
      ? previous
      : undefined
    // The cost a kept checkpoint holds is counted even once the total reached the limit: it is already
    // read, so counting it asks for no page, and leaving it out would keep a finished run's share out of
    // `finishedCostMicroUsd`, which decides whether the verdict is settled before any mark is written. A
    // Work Item whose checkpoints were saved under a higher limit would otherwise be answered as still
    // counting, though the runs that had finished reached the lowered limit between them (ADR 0149).
    let runCostMicroUsd = checkpoint?.costMicroUsd ?? 0
    countCost(run, runCostMicroUsd)
    if (costMicroUsd >= limitMicroUsd) return checkpoint
    // A run that an earlier read covered to the end of its range, a run left open whose lease ended long
    // enough ago included, is counted from its checkpoint alone, so a Work Item whose runs are read one
    // after another leaves each read less to do, the runs that fit in one page included.
    if (checkpoint !== undefined && coversWorkItemAgentCostRunRange(checkpoint, range)) return checkpoint
    if (aborted()) {
      stoppedBeforeEnd = true
      return checkpoint
    }
    // The range of a run whose buckets have all ended before the bound is settled, so a read that
    // reaches its end may keep its whole cost: a later write into it raises the member's late usage
    // sequence, which drops the checkpoint. A run still being worked on is not settled, since its lease
    // ends after the read.
    const settledRangeEnd = range.until <= settledBefore ? range.until : undefined
    const pages = workItemDependencies.agentRunUsage.readMemberCostPages(
      directoryId, run.assigneeUserId, run.instanceIdHash, checkpoint?.bucketStart ?? range.from, range.until, checkpoint?.recordKey, signal,
    )
    try {
      for await (const page of pages) {
        const { resumeFrom } = page
        // Pages come in key order, so the checkpoint stays at the newest position old enough to keep.
        if (resumeFrom !== undefined && resumeFrom.bucketStart < settledBefore && fitsWorkItemAgentCostCheckpointRecordKey(resumeFrom.recordKey)) {
          // The bucket started a bucket before the bound, so a write into it that this read could miss is
          // stored late and drops the checkpoint. The rows up to this key are not read again, and the
          // page's whole cost is the cost of the run's rows up to it.
          checkpoint = {
            runId: run.runId, bucketStart: resumeFrom.bucketStart, recordKey: resumeFrom.recordKey,
            costMicroUsd: runCostMicroUsd + page.costMicroUsd, lateUsageSequence,
          }
        } else if (
          resumeFrom !== undefined && resumeFrom.bucketStart <= settledBefore &&
          (checkpoint === undefined || resumeFrom.bucketStart > checkpoint.bucketStart)
        ) {
          // The bucket at the bound itself, or a sort key too long to keep, leaves the checkpoint at the
          // bucket's start, whose rows the next read reads again. It moves only forward: a checkpoint
          // inside an earlier bucket already counted rows the bucket's start would read again.
          checkpoint = {
            runId: run.runId, bucketStart: resumeFrom.bucketStart, costMicroUsd: runCostMicroUsd + resumeFrom.costBeforeMicroUsd, lateUsageSequence,
          }
        }
        countCost(run, page.costMicroUsd)
        runCostMicroUsd += page.costMicroUsd
        if (resumeFrom === undefined) {
          // Every row of the range was read, so a settled range leaves a checkpoint at its exclusive end
          // that holds the run's whole cost and no sort key: the next read asks for no page of this run.
          if (settledRangeEnd !== undefined) {
            checkpoint = { runId: run.runId, bucketStart: settledRangeEnd, costMicroUsd: runCostMicroUsd, lateUsageSequence }
          }
          break
        }
        if (costMicroUsd >= limitMicroUsd) break
        if (budget.followUpPagesLeft === 0 || aborted()) {
          stoppedBeforeEnd = true
          break
        }
        budget.followUpPagesLeft -= 1
      }
    } catch (error) {
      // The deadline gave up the query in flight, so the run stays read to its last whole page: the
      // checkpoint of the pages before it stands and the read is unfinished. Any other failure fails the
      // read, as a failed read of a page always has.
      if (!isStoppedByDeadline(error, signal)) throw error
      stoppedBeforeEnd = true
    }
    return checkpoint
  })
  const kept = checkpoints.filter((checkpoint): checkpoint is WorkItemAgentCostRunCheckpoint => checkpoint !== undefined)
  // A read that moved no checkpoint, such as one whose runs were all read to their end before, writes
  // nothing. A checkpoint taken again at the same bucket under a new sequence is saved too, or it would
  // be dropped and read from the start at every read.
  if (kept.some((checkpoint) => {
    const previous = saved.get(checkpoint.runId)
    return previous?.bucketStart !== checkpoint.bucketStart || previous.recordKey !== checkpoint.recordKey ||
      previous.lateUsageSequence !== checkpoint.lateUsageSequence
  })) {
    // The save replaces whatever the row holds at the revision that was read, so progress of another
    // generation is replaced along with its revision. That is this check's to replace only while the
    // generation it counts for is still the Work Item's own, which the condition check committed with the
    // save asserts; a stale check would otherwise drop the progress of the Work Item created under the ID
    // after the one it read (ADR 0149).
    const fence = progress !== undefined && !isSameWorkItemGeneration(progress.workItemGeneration, generation)
      ? createCostCheckWorkItemGenerationFence(directoryId, teamId, workItemId, generation)
      : undefined
    // A save that loses to a concurrent check leaves that check's progress, which only means more to
    // read next time: each checkpoint holds the cost of the rows it covers, so nothing is counted twice.
    // A save that fails leaves the saved progress as it was, so the cost read here still decides. A save
    // that does not answer within the wait is left to land on its own, for the same reason.
    const written = await waitWithinCostCheckBudget(
      store.saveWorkItemCostReadProgress(directoryId, teamId, workItemId, generation, kept, progress?.revision ?? 0, now, fence)
        .catch((error: unknown): undefined => {
          console.warn('The progress of a Work Item AI cost check could not be saved.', {
            correlationId, errorName: error instanceof Error ? error.name : typeof error,
          })
          return undefined
        }),
      writeWait(),
    )
    if (!written.settled) {
      console.warn('The progress of a Work Item AI cost check did not finish saving within its wait.', { correlationId })
    } else if (written.value === 'generation-not-confirmed') {
      console.warn('The progress of a Work Item AI cost check was not saved over the progress of another creation generation.', { correlationId })
    }
  }
  return {
    costMicroUsd,
    unfinished: stoppedBeforeEnd && costMicroUsd < limitMicroUsd,
    // A cost the finished runs reached the limit with is settled here: their rows are final, so no run
    // that closes later narrows a range it was read over (ADR 0149).
    reachedWithoutUnfinishedRuns: finishedCostMicroUsd >= limitMicroUsd,
  }
}

/**
 * Compares a Work Item's AI cost with the limit that applies to it, and marks the Work Item when the
 * cost reached the limit, without refusing anything. After a run reports, this lets agents and people
 * learn of the limit before the next run is refused; the active run is not stopped. A Team without a
 * limit reads nothing: a Work Item's own limit only adjusts the Team limit (ADR 0149). A mark already
 * in effect is trusted without reading the runs again; only the Project it recorded is brought up to
 * date, and an announcement it still owes, because the check that placed it could not read whom to tell,
 * is made good here. A new mark tells the assignee and the managers, whether or not the Team notifies of
 * run events. A check that is still counting places no mark and tells nobody; it only saved how far it
 * read.
 *
 * A mark, a saved reading position, and the runs all belong to one creation generation of the Work Item:
 * a Work Item created under the ID of a deleted one is not refused by its predecessor's mark, and none of
 * the predecessor's runs is counted for it. A write that lands on a row of another generation is sent as
 * one transaction with a condition check that the Work Item still carries the generation this check
 * counted for, so a check whose Work Item was replaced while it ran leaves the successor's rows alone.
 *
 * A new mark is committed with a condition check that every run the cost was added up for over an open
 * range is still `active`, so the ranges the mark stands on are the ranges the runs still hold. A run
 * closed before its lease while the mark was being written leaves it out and the check is still
 * `counting`: the next check adds the cost up over the narrower ranges, and marks the Work Item if it
 * still reaches the limit. Without that check a mark could stand on usage of the same instance's next run
 * on another Work Item, and it would then be trusted ahead of every later count (ADR 0149).
 *
 * That write is therefore what settles a cost standing on an open range, so a check that never learned
 * how it ended, because it failed or outlasted its wait, is still `counting` as well. A cost added up
 * only over ranges that can no longer move is settled before the write, and that check answers `reached`
 * however the write ended, since the next check places the mark. A cost the runs that had already
 * finished reached the limit with on their own is settled the same way, whatever the Work Item's open run
 * does: those rows are final, so no run closing narrows a range that cost was read over. Such a mark
 * fences no run, so a run that closed while it was written cannot cancel it either.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItem - Work Item, with its creation generation, the Project a new mark records, and the
 *   assignee it tells.
 * @param settings - Team Agent settings read for the request.
 * @param now - Time of the check.
 * @param signal - Bounds every read of the count: past it no new page is asked for, the reads in flight
 *   are given up, and no mark is placed from a cost still under the limit. A read the signal stopped
 *   leaves the check `counting`, never a failure, so the caller answers the same way as for a check the
 *   page budget stopped. Reading who a new mark tells and the writes carry no signal, so when the cost
 *   counted before it reached the limit and no run that had not finished is left to confirm, the mark
 *   with its notification and the progress read by then may still be written after it, and after the wait
 *   of `writeWait` as well.
 * @param writeWait - How long the check waits for each of its writes, the read of a new mark's recipients
 *   inside the mark's own wait and the read of an owed announcement's inside that announcement's, before
 *   it answers without it, so none of them can hold the answer past the check's total budget. A caller
 *   that starts no budget of its own waits {@link WORK_ITEM_AGENT_COST_CHECK_WRITE_TIMEOUT_MS} for each
 *   of them.
 * @param correlationId - Correlation ID of the request, logged with every warning the check writes, so a
 *   warning can be traced to the start, resume, take over, or report it belongs to.
 * @returns How the cost compares with the limit, and, for a cost still under it, the end of the range
 *   the cost was added up over for a run that had not finished, which a commit that adopts that run
 *   must still find.
 */
export async function markWorkItemAgentCostLimitWhenReached(
  directoryId: string,
  teamId: string,
  workItem: WorkItemAgentCostSubject,
  settings: Pick<AgentSettings, 'workItemCostLimitMicroUsd'>,
  now: Date,
  signal?: AbortSignal,
  writeWait: CostCheckWriteWait = () => WORK_ITEM_AGENT_COST_CHECK_WRITE_TIMEOUT_MS,
  correlationId?: string,
): Promise<WorkItemAgentCostCheckResult> {
  if (settings.workItemCostLimitMicroUsd === undefined) return { check: 'under' }
  try {
    return await compareAndMarkWorkItemAgentCost(
      directoryId, teamId, workItem, settings, now, signal, writeWait, correlationId,
    )
  } catch (error) {
    // Every read of the count reports a stop as the deadline's own reason: the run listing, which stops
    // by throwing because a partial listing would drop the progress of the runs it left out, and any
    // read the deadline gave up in flight. None of them is a failure of the check.
    if (!isStoppedByDeadline(error, signal)) throw error
    return { check: 'counting' }
  }
}

/**
 * Compares a Work Item's AI cost with its limit and marks it when the cost reached it, for
 * {@link markWorkItemAgentCostLimitWhenReached}, which answers for a read its deadline stopped.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItem - Work Item, with its creation generation, the Project a new mark records, and the
 *   assignee it tells.
 * @param settings - Team Agent settings read for the request.
 * @param now - Time of the check.
 * @param signal - Deadline of the count, carried to every read of the cost; reading whom a newly placed
 *   mark, or a mark that owes its announcement, tells and the writes after a count that reached the limit
 *   carry none.
 * @param writeWait - How long the check waits for each of its writes, under its total budget, the mark's
 *   write with the read of its recipients among them, and the announcement a mark in effect still owes.
 * @param correlationId - Correlation ID of the request, logged with every warning the check writes.
 * @returns How the cost compares with the limit, and, for a cost still under it, the end of the range
 *   the cost was added up over for a run that had not finished, which a commit that adopts that run
 *   must still find.
 * @throws The signal's reason when it stopped the read of the limit row, a listing of the runs, or the
 *   read of the saved progress; a page or late usage sequence read it stopped leaves the cost `counting`.
 */
async function compareAndMarkWorkItemAgentCost(
  directoryId: string,
  teamId: string,
  workItem: WorkItemAgentCostSubject,
  settings: Pick<AgentSettings, 'workItemCostLimitMicroUsd'>,
  now: Date,
  signal: AbortSignal | undefined,
  writeWait: CostCheckWriteWait,
  correlationId: string | undefined,
): Promise<WorkItemAgentCostCheckResult> {
  const store = workItemDependencies.agentRuns
  const { workItemId, generation, projectId } = workItem
  const row = await store.getWorkItemCostLimit(directoryId, teamId, workItemId, signal)
  const limit = resolveWorkItemCostLimit(settings, row)
  if (limit === undefined) return { check: 'under' }
  if (isWorkItemCostLimitReached(row, limit, generation)) {
    // Keep the recorded Project current for a Work Item that moved; who sees the mark is decided from the Work Item itself.
    if (row?.reachedLimitMicroUsd !== undefined && row.projectId !== projectId) {
      // The mark itself already decides the answer, so a record this check stopped waiting for is left
      // to land on its own, and the next check of the Work Item writes it again if it did not. It is
      // conditional on the Project and the generation this check read, so one that lands late, after
      // another check recorded a further move or after the Work Item was replaced under its ID, writes
      // nothing instead of recording the Project the Work Item has left.
      const recorded = await waitWithinCostCheckBudget(
        store.recordWorkItemCostLimitProject(
          directoryId, teamId, workItemId, generation, row.reachedLimitMicroUsd, row.projectId, projectId,
        ).catch((error: unknown): undefined => {
          // The mark itself decides the answer, so a record that failed is logged and the next check of
          // the Work Item writes it again; it never turns a settled refusal into a retryable failure.
          console.warn('The Project of a Work Item AI cost limit mark could not be recorded.', {
            correlationId, errorName: error instanceof Error ? error.name : typeof error,
          })
          return undefined
        }),
        writeWait(),
      )
      if (!recorded.settled) {
        console.warn('The Project of a Work Item AI cost limit mark did not finish recording within its wait.', { correlationId })
      }
    }
    // A mark whose check could not read whom to tell was placed owing its announcement, so this check,
    // which has read the row anyway, makes good on it: the recipients are read again and the event is
    // committed with the clearing of what the mark owes, at most once for that mark. The answer is the
    // mark's either way, so an announcement that failed or outlasted its wait is only logged and the next
    // check that finds the mark in effect tries again (ADR 0149).
    if (row?.announcementPending === true && row.reachedLimitMicroUsd !== undefined && row.reachedAt !== undefined) {
      const announced = await waitWithinCostCheckBudget(
        announceOwedWorkItemCostLimitMark(
          directoryId, teamId, workItem, row.reachedLimitMicroUsd, row.reachedAt, correlationId,
        ),
        writeWait(),
      )
      if (!announced.settled) {
        console.warn('The owed notification of a Work Item AI cost limit mark did not finish writing within its wait.', { correlationId })
      }
    }
    return { check: 'reached' }
  }
  const read = await readWorkItemAgentCost(
    directoryId, teamId, workItemId, generation, limit, now, signal, writeWait, correlationId,
  )
  // Past the run cap the cost is a lower bound and is compared as it is; only an unfinished read waits,
  // also one that reached the limit while the ranges of runs that had not finished kept narrowing.
  if (read.unfinished) return { check: 'counting' }
  // A cost under the limit lets the caller commit, so the end of the range it was added up over for a run
  // that had not finished is carried out with it; the caller refuses a run whose range now ends later.
  if (read.costMicroUsd < limit) return { check: 'under', unfinishedRunCountedUntil: read.unfinishedRunCountedUntil }
  if (read.countedUnfinishedRunIds.length > WORK_ITEM_AGENT_COST_MARK_MAX_ACTIVE_RUN_CHECKS) {
    // One transaction cannot fence this many runs alongside the mark, its generation check, and the
    // event that announces it, so the cost cannot be marked as it stands. A Work Item holds one claim, so
    // this needs more runs listed as unfinished than a take over can leave behind.
    console.warn('The AI cost limit mark of a Work Item fences more unfinished runs than one transaction holds.', { correlationId })
    return { check: 'counting' }
  }
  // What a mark write whose outcome the check never learned leaves it with. A cost added up only over
  // ranges that can no longer move is settled before the write, so the refusal stands whether or not the
  // mark landed, and the next check places it with its announcement. So is one the runs that had finished
  // reached the limit with on their own, which fences no run either. A cost that stands on the open range
  // of a run is settled only by the write itself, whose condition check confirms that run is still
  // active: a write that failed or outlasted its wait may be one that condition cancelled, in which case
  // the cost holds usage of a range the run no longer has, which can be the same instance's next run on
  // another Work Item. So the Work Item is answered as still counting, and the next check adds the cost
  // up over the ranges the runs hold then and marks the Work Item if it still reaches the limit
  // (ADR 0149).
  const unconfirmedCheck: WorkItemAgentCostLimitCheck = read.countedUnfinishedRunIds.length === 0 ? 'reached' : 'counting'
  // The read of the recipients is waited for inside the same bound as the transaction it feeds, so the
  // mark counts as one write of the check however long that read takes. The generation of the mark this
  // check read is the compare-and-set the write stands on, so it replaces that mark and no other,
  // whichever way the clocks that stamped the two creates ran. Within this Work Item's own generation it
  // only raises the mark, so a concurrent check that found a lower limit reached cannot leave a mark
  // below the limit in effect. The runs the cost was added up for while they had not finished are fenced
  // with it: one closed before its lease since holds a shorter range, so the cost may hold usage that is
  // no longer the Work Item's, and neither a mark nor its announcement is placed from it. The condition
  // check that fences the generation is built for every mark; which transactions commit with it is
  // {@link markAndAnnounceWorkItemCostLimit}'s to decide. A cost the finished runs reached the limit with
  // fences none of them, so a run closing while the mark is written cannot cancel it and its announcement
  // goes out (ADR 0149).
  const marked = await waitWithinCostCheckBudget(
    markAndAnnounceWorkItemCostLimit(
      directoryId, teamId, workItem, row?.workItemGeneration, limit, now,
      createCostCheckWorkItemGenerationFence(directoryId, teamId, workItemId, generation),
      read.countedUnfinishedRunIds, correlationId,
    ),
    writeWait(),
  )
  // A mark this check stopped waiting for may still land, with the one notification its transaction
  // carries. When every counted run had finished, the cost is settled and the Work Item is reported as an
  // existing mark rather than a new one, since only a write known to have placed the mark may report it
  // as placed here; over an open range the Work Item is reported as still counting, and the next check
  // counts again over the ranges the runs hold then.
  if (!marked.settled) {
    console.warn('The AI cost limit mark of a Work Item did not finish writing within its wait.', { correlationId })
    return { check: unconfirmedCheck }
  }
  // The mark's own transaction, or the read of who it tells, failed and logged its warning. Nothing was
  // committed and none of its condition checks was read, so the answer rests on the ranges alone, as it
  // does for a write this check stopped waiting for.
  if (marked.value === undefined) return { check: unconfirmedCheck }
  if (marked.value === 'generation-not-confirmed') {
    // The Work Item the cost was counted for was deleted while the check ran, so the refusal is about a
    // Work Item nobody can read any more and the caller's own commit would refuse its request anyway. The
    // answer stays a refusal even for a cost counted over an open range, whose fence this cancellation
    // leaves unread: the Work Item created under the ID since has none of these runs, so the next check
    // of it counts nothing and the successor is never refused for them (ADR 0149). Nothing was committed,
    // so nobody was told either.
    console.warn('The AI cost limit mark of a Work Item was not written, since the Work Item no longer carries the generation the check counted for.', { correlationId })
    return { check: 'reached' }
  }
  if (marked.value === 'active-run-not-confirmed') {
    // A run the cost was added up for over its open range closed before its lease while the mark was
    // being written, so the range it was counted over ends earlier now and the cost may hold usage of the
    // same instance's next run on another Work Item. The cost is not settled: it is counted again over
    // the ranges the runs hold now, and the next check marks the Work Item if it still reaches the limit.
    // Were the mark written, it would be trusted ahead of every later count and refuse the Work Item for
    // usage that is not its own (ADR 0149).
    console.warn('The AI cost limit mark of a Work Item was not written because a counted run is no longer active.', { correlationId })
    return { check: 'counting' }
  }
  return { check: marked.value === 'written' ? 'newly-reached' : 'reached' }
}

/**
 * Checks a Work Item's AI cost after a run's report, or before a report receipt replays, and marks
 * the Work Item when the cost reached its limit (ADR 0149). The report has committed, so the check
 * never fails it: a failure is only logged, without any amount, and the wait is bounded by
 * {@link WORK_ITEM_AGENT_COST_REPORT_CHECK_TIMEOUT_MS}, after which the report answers without it. Past
 * that deadline the check asks for no new page, gives up the count's reads in flight, and places no mark
 * from a cost still under the limit; the next check reads on. A read the deadline stopped is not logged as a
 * failure, since the same deadline is logged for the wait itself, and when the cost counted before it
 * reached the limit and no run that had not finished is left to confirm, the mark with its notification
 * and the saved progress may be written after the response. Those writes, the read of the mark's
 * recipients included, are waited for only while the check's total budget of
 * {@link startCostCheckWriteWait} lasts, so those waits end within one write wait of the deadline rather
 * than one per write. Like every check, a check still counting places no mark and tells nobody.
 *
 * The response waits at most `timeoutMs`; the check behind it may end later. `readSettings` carries no
 * deadline, so a slow settings read holds the check past the deadline and past the write budget, and
 * the check then reads nothing under the already aborted deadline and ends as still counting.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItem - Work Item of the run, with its creation generation as the report read it, the
 *   Project a new mark records, and the assignee it tells.
 * @param readSettings - Reads the Team Agent settings, inside the same bound.
 * @param timeoutMs - Milliseconds the report waits for the check, which also bounds its reads.
 * @param writeTimeoutMs - Milliseconds the check waits for one of its writes, within its total budget.
 * @param correlationId - Correlation ID of the report request, logged with every warning of the check.
 * @returns A promise that resolves once the check ended or the wait timed out.
 */
export async function checkWorkItemAgentCostLimitAfterReport(
  directoryId: string,
  teamId: string,
  workItem: WorkItemAgentCostSubject,
  readSettings: () => Promise<Pick<AgentSettings, 'workItemCostLimitMicroUsd'>>,
  timeoutMs = WORK_ITEM_AGENT_COST_REPORT_CHECK_TIMEOUT_MS,
  writeTimeoutMs = WORK_ITEM_AGENT_COST_CHECK_WRITE_TIMEOUT_MS,
  correlationId?: string,
): Promise<void> {
  const { signal: deadline, clear: clearDeadline } = startCostCheckDeadline(timeoutMs)
  // Started with the deadline, so the writes are bounded with the reads from the check's first read on.
  const writeWait = startCostCheckWriteWait(timeoutMs, writeTimeoutMs)
  try {
    const timedOut = new Promise<void>((resolve) => {
      deadline.addEventListener('abort', () => resolve(), { once: true })
    })
    // The settings read is made inside the chain, so a reader that throws at once, before it ever
    // returns a promise, takes the same warning path as one that rejects and never fails the report.
    const checked = Promise.resolve()
      .then(readSettings)
      .then(async (settings) => await markWorkItemAgentCostLimitWhenReached(
        directoryId, teamId, workItem, settings, new Date(), deadline, writeWait, correlationId,
      ))
      .then((): 'checked' => 'checked', (error: unknown): 'failed' => {
        console.warn('The Work Item AI cost limit could not be checked after an Agent Run report.', {
          correlationId, errorName: error instanceof Error ? error.name : typeof error,
        })
        return 'failed'
      })
    await Promise.race([checked, timedOut])
    // The report stops waiting at the deadline itself, and the count's reads in flight are given up
    // there, so the deadline is logged from the signal rather than from which of the two settled first.
    // Reading the recipients of a new mark and writing it carry no deadline and may finish later.
    if (deadline.aborted) {
      console.warn('The Work Item AI cost limit check after an Agent Run report ran past its deadline.', { correlationId })
    }
  } finally {
    // The wait ended, so the timer is cleared whether the check answered first or the deadline fired.
    clearDeadline()
  }
}

/**
 * What a start, resume, or take over whose AI cost check let it through must still find at its commit
 * (ADR 0149). The check counts the runs the Work Item had when it listed them, over the ranges they held
 * then, so a run created after that is not counted and neither is the usage a range that grew meanwhile
 * came to hold; a caller whose commit would adopt the Work Item's newest run must refuse one that is not
 * the run the check saw, or whose range no longer ends where the count read it to.
 */
export type WorkItemAgentCostAdmission =
  | {
      /** No limit applies to the Team, so no run was read and nothing binds the commit. */
      counted: false
    }
  | {
      /** The Work Item's runs were counted, and the commit must still find the same newest run. */
      counted: true
      /** Newest run of the Work Item when the count began, or undefined when it had no run then. */
      latestRunId: string | undefined
      /**
       * Exclusive end of the usage bucket range the count read for that newest run while it had not
       * finished, from {@link readUnfinishedRunCountedUntil}; undefined when it had already finished,
       * whose range no longer moves, or when no run was counted. A commit that adopts a run whose range
       * now ends later would leave the usage between the two ends uncounted.
       */
      unfinishedRunCountedUntil: string | undefined
    }

/**
 * Refuses a new run on a Work Item whose AI cost reached its limit (ADR 0149). The check is not
 * fenced: the cost is an estimate that arrives late, and the Team limit is fenced by the settings
 * revision check of the run's transaction. A check that is still counting does not let the run start
 * on a partial cost; it fails as retryable, and each retry reads on from where it stopped. The count's
 * reads are bounded by {@link WORK_ITEM_AGENT_COST_START_CHECK_TIMEOUT_MS}, since a Work Item with many
 * runs reads one page per run outside the page budget; past it the run fails the same retryable way,
 * with the progress of the runs read saved, so each retry reads the runs the one before it left over.
 * The deadline starts before the first read of the count and is carried to every one of them, the
 * reads in flight included, so no slow read of the count can push the answer past it. What follows a
 * count that reached the limit lies outside it: reading who a newly placed mark tells and the mark's
 * write with its notification, as do the progress save and the other writes. Each of them is waited for
 * at most {@link WORK_ITEM_AGENT_COST_CHECK_WRITE_TIMEOUT_MS}, the read of the recipients inside the
 * wait of the mark it feeds, and only while the total budget of {@link startCostCheckWriteWait} lasts,
 * so none that never answers can hold back the answer either: a progress save given up this way only
 * leaves more to read next time, and a mark given up this way still refuses the run when the cost that
 * reached the limit was added up over ranges that can no longer move, the runs that had already finished
 * having reached it on their own included, and still carries its one notification when it lands. A cost
 * that stands on the open range of a run is settled by that write alone, so a run whose mark failed or
 * was given up fails the retryable way instead, and the next check writes the mark with its notification.
 *
 * The check as a whole therefore answers within 12 seconds of its first read. That bounds the check, not
 * the request: the caller authorizes the credential and reads the Work Item and the settings before it,
 * and reads the run and commits after it, and that work is outside the budget, so a request whose own
 * reads were slow can still outlast the MCP's 15 second request timeout and leave the agent with no
 * answer to retry on.
 *
 * The Work Item's newest run is read before the count and returned, so that a caller whose commit
 * adopts the newest run can refuse a run created while the cost was counted, whose own cost no page of
 * this check covered. The end of the range that run was counted over is returned with it while the run
 * had not finished, since a finish the agent records past its lease moves that end later, over usage
 * already stored that no page covered either.
 *
 * A Work Item created under the ID of a deleted one is a different Work Item with no runs of its own, so
 * neither the predecessor's mark nor its runs refuse it: every read and every conditional write of the
 * check names the Work Item's creation generation (ADR 0149).
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItem - Work Item the run would claim, with its creation generation, the Project a new mark
 *   records, and the assignee it tells.
 * @param settings - Team Agent settings read for the request.
 * @param now - Time of the check.
 * @param timeoutMs - Milliseconds the count's reads may take before the run is refused as still counting.
 * @param writeTimeoutMs - Milliseconds the check waits for one of its writes within its total budget.
 * @param correlationId - Correlation ID of the request, logged with every warning of the check.
 * @returns What the caller's commit must still find, or that nothing was counted when no limit applies.
 * @throws AgentRunError conflict with reason `cost_limit_exceeded` when the cost reached the limit, and
 * retryable `temporarily_unavailable` while the cost is still being counted.
 */
export async function enforceWorkItemAgentCostLimit(
  directoryId: string,
  teamId: string,
  workItem: WorkItemAgentCostSubject,
  settings: Pick<AgentSettings, 'workItemCostLimitMicroUsd'>,
  now: Date,
  timeoutMs = WORK_ITEM_AGENT_COST_START_CHECK_TIMEOUT_MS,
  writeTimeoutMs = WORK_ITEM_AGENT_COST_CHECK_WRITE_TIMEOUT_MS,
  correlationId?: string,
): Promise<WorkItemAgentCostAdmission> {
  // A Team without a limit reads nothing, the newest run included: a Work Item's own limit only adjusts
  // the Team limit (ADR 0149).
  if (settings.workItemCostLimitMicroUsd === undefined) return { counted: false }
  // Started before the newest run is read, so the deadline bounds that read too: it is the first of the
  // check's reads, and a slow one would otherwise push the whole answer past the deadline.
  const { signal: deadline, clear: clearDeadline } = startCostCheckDeadline(timeoutMs)
  // Started with the deadline, so the reads and the writes that follow them share one total budget.
  const writeWait = startCostCheckWriteWait(timeoutMs, writeTimeoutMs)
  let latestRunId: string | undefined
  let counted: WorkItemAgentCostCheckResult
  try {
    // Read before the runs are listed, so every run the count could miss came after it.
    latestRunId = await workItemDependencies.agentRuns.getLatestRunId(directoryId, teamId, workItem.workItemId, deadline)
    counted = await markWorkItemAgentCostLimitWhenReached(
      directoryId, teamId, workItem, settings, now, deadline, writeWait, correlationId,
    )
  } catch (error) {
    // The newest run's read reports a stop as the deadline's own reason, like the reads of the count
    // itself. The run is refused as still counting, like a check the page budget stopped.
    if (!isStoppedByDeadline(error, deadline)) throw error
    counted = { check: 'counting' }
  } finally {
    // Every read of the check has answered or been given up here, so the timer is cleared.
    clearDeadline()
  }
  if (counted.check === 'counting') throw createAgentRunCostStillCountingError()
  if (counted.check !== 'under') throw createAgentRunCostLimitExceededError()
  return { counted: true, latestRunId, unfinishedRunCountedUntil: counted.unfinishedRunCountedUntil }
}

/**
 * A marked Work Item as the caller of a cost-limited listing may see it now (ADR 0149): the Project it
 * is assigned to and the member accountable for it, which are what an announcement the mark still owes
 * is addressed from. The listing reads it instead of a bare yes or no, so the one read that authorizes
 * the Work Item also says whom to tell, and a Work Item the caller may not see has nothing to announce
 * from here.
 */
export type VisibleMarkedWorkItem = Pick<WorkItemAgentCostSubject, 'projectId' | 'assigneeUserId'>

/** Mark an owed announcement stands for (ADR 0149), as the listing read it. */
type OwedWorkItemCostLimitMark = {
  /** Limit the mark was placed for, in micro USD. */
  reachedLimitMicroUsd: number
  /** Time of the mark, which names its event. */
  reachedAt: string
}

/**
 * A mark one cost-limited listing found still owing its announcement (ADR 0149). It is only a candidate:
 * the announcement goes out once the listing picks the mark and a read made for its caller authorized the
 * Work Item.
 */
type OwingMarkOfCostLimitedListing = {
  /** Work Item ID of the mark. */
  workItemId: string
  /** Generation the mark recorded, which the authorizing read compares with the Work Item's own. */
  generation: WorkItemGeneration
  /** Limit and time of the mark as the listing read it. */
  owes: OwedWorkItemCostLimitMark
  /**
   * The Work Item as the list's own read authorized it for the caller; undefined for a mark past the
   * list's bound, which the list never checked and which must be authorized before it is announced.
   */
  authorized: VisibleMarkedWorkItem | undefined
}

/**
 * Orders the marks that still owe their announcement for one cost-limited listing to pick from, starting
 * at a random one and wrapping around (ADR 0149). A listing takes only the first few, so always starting
 * at the same mark would let marks whose announcement keeps failing, or that the caller cannot view, hold
 * back every mark after them for good; a random start lets every listing reach a different part, so each
 * owed announcement is reached in time.
 *
 * @param marks - Marks that still owe their announcement, in sort key order.
 * @param random - Number in [0, 1) that picks the first mark.
 * @returns The same marks, starting at the picked one.
 */
export function rotateOwingMarksOfCostLimitedListing<T>(marks: readonly T[], random: number): T[] {
  if (marks.length === 0) return []
  const first = Math.min(marks.length - 1, Math.floor(random * marks.length))
  return [...marks.slice(first), ...marks.slice(0, first)]
}

/**
 * Most announcements one cost-limited listing makes good on (ADR 0149). The listing reads every mark row
 * of the Team anyway, so it is the one ordinary Team activity that finds an owed announcement without
 * anybody touching the Work Item itself: once a mark is placed, agents skip the Work Item, its run is
 * finished, and nothing else reads the row again. Each announcement reads the recipients, which for a
 * Work Item without a Project reads the manager rows of every Project of the Team, so the listing makes
 * good on only this many, picked from a random start, and leaves the rest to later listings. A Team
 * normally owes none, since a mark owes its announcement only when the recipient read failed at the
 * moment it was placed, so a listing that sends nothing extra is the ordinary case; two per listing clear
 * a handful within the first `get_next_task` calls of an agent.
 */
export const WORK_ITEM_COST_LIMITED_LIST_MAX_OWED_ANNOUNCEMENTS = 2

/**
 * Lists the Work Items of a Team whose reached mark is in effect, so agents can skip them before a
 * start is refused (ADR 0149). Like the check, a Team without a limit reads nothing. Each marked Work
 * Item is authorized against its current state, not the Project recorded with its mark, so a Work
 * Item that moved into a Project the caller cannot view is left out at once. The same read decides
 * whether the Work Item under the ID is still the one the mark was placed on: a Work Item created after
 * the marked one was deleted has none of its runs, so its predecessor's mark never lists it.
 *
 * The rows the listing reads also say which marks still owe their announcement, so all of them are
 * reported for the caller to pick from. One this very listing authorized carries the Work Item as that
 * read returned it, so its announcement is addressed from the Project and the assignee it has now.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param settings - Team Agent settings read for the request.
 * @param readVisibleMarkedWorkItem - The Work Item as it is now, when the caller may view it and it is
 * still the Work Item the mark was placed on, told from the generation the mark recorded; undefined
 * otherwise.
 * @param signal - Stops starting new visibility checks once aborted; the checks in flight finish.
 * @returns At most {@link WORK_ITEM_COST_LIMITED_LIST_MAX_IDS} visible Work Item IDs, in sort key order,
 * without any amount, and the marks that still owe their announcement, among them and past the bound. The
 * cut is made after the visibility check, and the checks stop once it is reached; the marks past it are
 * not checked here, so their IDs stay off the list and only an authorizing read made after the answer
 * lets their announcements out.
 */
async function listCostLimitedWorkItemIds(
  directoryId: string,
  teamId: string,
  settings: Pick<AgentSettings, 'workItemCostLimitMicroUsd'>,
  readVisibleMarkedWorkItem: (workItemId: string, generation: WorkItemGeneration) => Promise<VisibleMarkedWorkItem | undefined>,
  signal?: AbortSignal,
): Promise<{
  /** The visible Work Item IDs, in sort key order. */
  workItemIds: string[]
  /** Marks that still owe their announcement, in sort key order; none the caller was found not to view. */
  owing: OwingMarkOfCostLimitedListing[]
}> {
  if (settings.workItemCostLimitMicroUsd === undefined) return { workItemIds: [], owing: [] }
  const rows = await workItemDependencies.agentRuns.listWorkItemCostLimits(directoryId, teamId)
  // The rows alone do not say which Work Item holds each ID now, so the generation each mark names is
  // carried to the read below and compared there. A row without a mark names no generation and can
  // never be in effect.
  const marked = rows.flatMap((row) => {
    const generation = row.workItemGeneration
    if (generation === undefined) return []
    if (!isWorkItemCostLimitReached(row, resolveWorkItemCostLimit(settings, row), generation)) return []
    const { reachedLimitMicroUsd, reachedAt } = row
    // The mark the row carries names the announcement it owes: its limit and its time are the
    // compare-and-set the retry stands on, and the time also names the event, so a retry can add no
    // second one. A mark in effect always carries both, which the types alone do not say.
    const owes = row.announcementPending === true && reachedLimitMicroUsd !== undefined && reachedAt !== undefined
      ? { reachedLimitMicroUsd, reachedAt }
      : undefined
    return [{ workItemId: row.workItemId, generation, owes }]
  })
  const visible: string[] = []
  const owing: OwingMarkOfCostLimitedListing[] = []
  // The Work Items are checked a batch at a time, so no new check starts once enough are listed or the
  // caller stopped waiting.
  let start = 0
  for (
    ;
    start < marked.length && visible.length < WORK_ITEM_COST_LIMITED_LIST_MAX_IDS && signal?.aborted !== true;
    start += usageReadConcurrency
  ) {
    const batch = marked.slice(start, start + usageReadConcurrency)
    const allowed = await Promise.all(batch.map((row) => readVisibleMarkedWorkItem(row.workItemId, row.generation)))
    batch.forEach((row, index) => {
      const workItem = allowed[index]
      if (workItem === undefined) return
      visible.push(row.workItemId)
      // The read above authorized this Work Item for the caller, so an announcement it owes is reported
      // with the Project and the assignee that read returned.
      if (row.owes !== undefined) {
        owing.push({ workItemId: row.workItemId, generation: row.generation, owes: row.owes, authorized: workItem })
      }
    })
  }
  // The list stops at its bound, but an announcement owed past it must not wait for an operation on that
  // Work Item, so the marks the list left unchecked that still owe one, which are few, are handed back to
  // be authorized and announced once the answer is decided, where nothing they do can change it.
  for (const { workItemId, generation, owes } of marked.slice(start)) {
    if (owes !== undefined) owing.push({ workItemId, generation, owes, authorized: undefined })
  }
  return { workItemIds: visible.slice(0, WORK_ITEM_COST_LIMITED_LIST_MAX_IDS), owing }
}

/**
 * Milliseconds the agent context waits for its cost-limited list, well under the MCP request timeout,
 * so a slow read of the marks cannot hold back held runs or other Teams' work (ADR 0149). The
 * announcements the listing makes good on for marks that still owe one are waited for inside this budget
 * too, so it bounds the whole listing and not just its reads.
 */
export const WORK_ITEM_COST_LIMITED_LIST_TIMEOUT_MS = 3_000

/**
 * Most Work Item IDs the agent context lists as cost-limited, so the list stays a small part of the
 * response the MCP reads (2 MiB). Work Items past it are still refused when a run would start.
 */
export const WORK_ITEM_COST_LIMITED_LIST_MAX_IDS = 1_000

/**
 * Milliseconds from the start of one cost-limited listing until which the announcements it makes good on
 * are waited for (ADR 0149). They are sent after the list is decided, so none of them can change the
 * answer, empty it at the deadline, or fail it. They are waited for only until this point of the listing,
 * which is half of {@link WORK_ITEM_COST_LIMITED_LIST_TIMEOUT_MS}: a listing that decided its list sooner
 * answers by then at the latest, and one that took longer sends them without waiting. So the announcements
 * never hold a listing past what its own reads already took or past this point, and whatever reads the
 * agent context under a bound of its own, such as the notice a report adds within the MCP's 3 seconds,
 * keeps at least the other half of the listing's budget for the request and the reads around it. They
 * still take part of that bound when the list is decided early, so on a slow request an owed announcement
 * can make one such notice miss its bound, which the next report gives again. They share one wait rather
 * than taking one each, and a listing with nothing owed, which is every listing of a Team whose recipient
 * reads never failed, waits for nothing at all. This is a wait and not a deadline: the announcement
 * carries no signal, so one the listing stopped waiting for, or sent without waiting, may still land with
 * the one event its transaction holds, and when it does not, the next listing tries again.
 */
export const WORK_ITEM_COST_LIMITED_LIST_ANNOUNCEMENT_HORIZON_MS = 1_500

/**
 * Makes good on the announcements the marks of one listing still owe (ADR 0149), so a mark whose
 * recipient read failed is announced from ordinary Team activity instead of waiting for somebody to touch
 * the Work Item: once a mark is placed, agents skip the Work Item, its run is finished and reports no
 * more, and the Web view only reads.
 *
 * Each announcement goes through the same path as the one a refused start makes good on, so it commits
 * the event with the clearing of what the mark owes in one transaction conditional on the row still
 * carrying that very mark, under the Work Item's generation fence, and with the event key taken from the
 * mark's own time. Concurrent listings therefore announce the mark once between them, and a retry adds no
 * second event.
 *
 * At most {@link WORK_ITEM_COST_LIMITED_LIST_MAX_OWED_ANNOUNCEMENTS} of them go out, picked in the given
 * order. One whose Work Item had to be read first starts as soon as that read authorizes it. One the list
 * already authorized starts at once unless the reads still in flight for marks before it could take all the
 * room that is left, so a slow read holds back only the place it holds: a mark the list authorized still
 * goes out into any place left over, and one still waiting when the wait runs out is left for a later
 * listing.
 *
 * Nothing here decides the listing's answer, which is already settled: every failure is logged as a
 * warning without any amount and the next listing or check tries again.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param owing - Marks that still owe their announcement, in the order to pick them. One the list did not
 * authorize is read with `readVisibleMarkedWorkItem` once it is reached.
 * @param readVisibleMarkedWorkItem - The listing's own visibility read, which authorizes those marks.
 * @param timeoutMs - Milliseconds to wait for all of them together: what is left until
 * {@link WORK_ITEM_COST_LIMITED_LIST_ANNOUNCEMENT_HORIZON_MS} from the listing's start, or 0 to send them
 * without waiting.
 * @param correlationId - Correlation ID of the agent context request, logged with a warning.
 * @returns Resolves once they were committed, found no longer owed, failed, or outlasted the wait.
 */
async function announceOwedMarksOfCostLimitedListing(
  directoryId: string,
  teamId: string,
  owing: readonly OwingMarkOfCostLimitedListing[],
  readVisibleMarkedWorkItem: (workItemId: string, generation: WorkItemGeneration) => Promise<VisibleMarkedWorkItem | undefined>,
  timeoutMs: number,
  correlationId: string | undefined,
): Promise<void> {
  if (owing.length === 0) return
  const stopAt = Date.now() + timeoutMs
  const sent: Promise<void>[] = []
  const reading = new Set<Promise<void>>()
  /**
   * Starts the announcement of one mark at once while the listing has room. The room is taken in the same
   * step, so concurrent reads cannot exceed it.
   *
   * @param mark - Mark that still owes its announcement.
   * @param workItem - The Work Item as a read authorized it for the caller.
   */
  const announce = ({ workItemId, generation, owes }: OwingMarkOfCostLimitedListing, workItem: VisibleMarkedWorkItem) => {
    if (sent.length >= WORK_ITEM_COST_LIMITED_LIST_MAX_OWED_ANNOUNCEMENTS) return
    sent.push(announceOwedWorkItemCostLimitMark(
      directoryId, teamId, { workItemId, generation, ...workItem }, owes.reachedLimitMicroUsd, owes.reachedAt, correlationId,
    ))
  }
  /**
   * Authorizes one mark past the list's bound for the caller and announces it. A read that fails only
   * leaves its mark for a later listing.
   *
   * @param mark - Mark that still owes its announcement.
   * @returns Resolves once the mark was authorized or passed over; the announcement itself is in `sent`.
   */
  const readAndAnnounce = async (mark: OwingMarkOfCostLimitedListing) => {
    try {
      const workItem = await readVisibleMarkedWorkItem(mark.workItemId, mark.generation)
      if (workItem !== undefined) announce(mark, workItem)
    } catch (error) {
      // Only how the read failed is logged, never the error, which carries the Work Item it read.
      console.warn('A Work Item past the cost-limited list could not be authorized for its owed notification.', {
        correlationId, errorName: error instanceof Error ? error.name : typeof error,
      })
    }
  }
  /**
   * Goes through the marks in order until the listing has no room left, starting nothing new once a wait
   * for a read ran past the listing's own.
   *
   * @returns Resolves once the announcements it started settled and no read can add another.
   */
  const announceInOrder = async () => {
    let next = 0
    let stopped = false
    while (sent.length < WORK_ITEM_COST_LIMITED_LIST_MAX_OWED_ANNOUNCEMENTS) {
      const mark = stopped ? undefined : owing[next]
      // Every read in flight is of an earlier mark and holds one place of the room, so a mark the list
      // authorized goes out at once when a place is left over, and otherwise once a read gives one up.
      if (mark?.authorized !== undefined && sent.length + reading.size < WORK_ITEM_COST_LIMITED_LIST_MAX_OWED_ANNOUNCEMENTS) {
        announce(mark, mark.authorized)
        next += 1
      } else if (mark !== undefined && mark.authorized === undefined && reading.size < usageReadConcurrency) {
        const read: Promise<void> = readAndAnnounce(mark).then(() => { reading.delete(read) })
        reading.add(read)
        next += 1
      } else if (reading.size > 0) {
        await Promise.race(reading)
        stopped = Date.now() >= stopAt
      } else {
        break
      }
    }
    await Promise.all(sent)
  }
  const announced = await waitWithinCostCheckBudget(announceInOrder(), timeoutMs)
  if (!announced.settled) {
    console.warn('The owed notifications of Work Item AI cost limit marks did not finish writing within the listing\'s wait.', { correlationId })
  }
}

/**
 * Lists the cost-limited Work Items for the agent context, which only uses them to skip Work Items
 * early: a start, resume, or takeover still checks the Work Item's own cost. Any failure, or a read
 * that runs past the deadline, gives an empty list instead of failing the context, and the list is
 * cut at {@link WORK_ITEM_COST_LIMITED_LIST_MAX_IDS}. Past the deadline no new visibility check starts;
 * the reads in flight, and a listing of the marks already under way, finish and their result is dropped.
 *
 * A listing whose rows show marks still owing their announcement makes good on up to
 * {@link WORK_ITEM_COST_LIMITED_LIST_MAX_OWED_ANNOUNCEMENTS} of them, picked from a random start among all
 * it found on the list and past its bound. They are sent after the answer is decided, so they cannot
 * change it, empty it at the deadline, or fail it, and are waited for only until
 * {@link WORK_ITEM_COST_LIMITED_LIST_ANNOUNCEMENT_HORIZON_MS} from the listing's start, and never past
 * `timeoutMs`, so the whole listing still answers within its timeout. A listing the deadline stopped
 * reports no owed mark at all, so it announces nothing and the next listing finds them again.
 * Marks past the list's bound that still owe their announcement are authorized for the caller only then,
 * after the answer and within the same wait, with a read that fails leaving its mark for the next
 * listing, so neither their reads nor their failures can change, empty, or fail the list.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param settings - Team Agent settings read for the request.
 * @param readVisibleMarkedWorkItem - The Work Item as it is now, when the caller may view it and it still
 * carries the generation the mark recorded, so the mark belongs to this Work Item and not to a deleted
 * one that held the same ID; undefined otherwise. Its Project and assignee address an announcement the
 * mark still owes.
 * @param timeoutMs - Milliseconds the whole listing may take, the announcements it makes good on included.
 * @param correlationId - Correlation ID of the agent context request, logged with a warning of the list.
 * @param random - Number in [0, 1) that picks the owed announcement to start at.
 * @returns At most {@link WORK_ITEM_COST_LIMITED_LIST_MAX_IDS} Work Item IDs, in sort key order; empty
 * when they could not be listed in time.
 */
export async function listCostLimitedWorkItemIdsForAgents(
  directoryId: string,
  teamId: string,
  settings: Pick<AgentSettings, 'workItemCostLimitMicroUsd'>,
  readVisibleMarkedWorkItem: (workItemId: string, generation: WorkItemGeneration) => Promise<VisibleMarkedWorkItem | undefined>,
  timeoutMs = WORK_ITEM_COST_LIMITED_LIST_TIMEOUT_MS,
  correlationId?: string,
  random = Math.random(),
): Promise<string[]> {
  if (settings.workItemCostLimitMicroUsd === undefined) return []
  // Taken with the deadline, so the announcements that follow the list are waited for only within the
  // first part of the listing's own budget instead of adding a wait of their own to it.
  const startedAt = Date.now()
  const { signal: deadline, clear: clearDeadline } = startCostCheckDeadline(timeoutMs)
  let result: Awaited<ReturnType<typeof listCostLimitedWorkItemIds>> | undefined
  try {
    const timedOut = new Promise<undefined>((resolve) => {
      deadline.addEventListener('abort', () => resolve(undefined), { once: true })
    })
    const listed = listCostLimitedWorkItemIds(directoryId, teamId, settings, readVisibleMarkedWorkItem, deadline)
      .catch((error: unknown): Awaited<ReturnType<typeof listCostLimitedWorkItemIds>> => {
        // Only how the read failed is logged, never the error itself: it carries the marks and the Work
        // Items the visibility check read, which the agent context must not leak into the log.
        console.warn('The cost-limited Work Items could not be listed for the agent context.', {
          correlationId, errorName: error instanceof Error ? error.name : typeof error,
        })
        return { workItemIds: [], owing: [] }
      })
    result = await Promise.race([listed, timedOut])
  } finally {
    // The wait ended, so the timer is cleared whether the list arrived first or the deadline fired.
    clearDeadline()
  }
  if (result === undefined) {
    console.warn('The cost-limited Work Items for the agent context ran past their deadline.', { correlationId })
    return []
  }
  // The answer is decided here, so the announcements that follow can neither change it nor fail it, and
  // they are waited for only until the horizon of the listing's own budget. Within it they are waited for
  // rather than left behind, so the Lambda is not frozen with a transaction of theirs in flight.
  await announceOwedMarksOfCostLimitedListing(
    directoryId, teamId, rotateOwingMarksOfCostLimitedListing(result.owing, random), readVisibleMarkedWorkItem,
    Math.max(0, startedAt + Math.min(WORK_ITEM_COST_LIMITED_LIST_ANNOUNCEMENT_HORIZON_MS, timeoutMs) - Date.now()),
    correlationId,
  )
  return result.workItemIds
}

/**
 * Largest agent context response body, in bytes, that the cost-limited list may grow to: the MCP reads
 * at most 2 MiB, and this keeps 64 KiB of that free.
 */
export const AGENT_CONTEXT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024 - 64 * 1024

/**
 * Puts as many cost-limited Work Item IDs into the agent context as fit in its response budget, measured
 * as the UTF-8 bytes of the JSON body. The rest of the context is kept whole, so a context that only
 * fits without the list still answers; the list is advisory and starts still check each Work Item.
 *
 * @param context - Agent context, whose own list is replaced.
 * @param workItemIds - Cost-limited Work Item IDs, in the order to keep.
 * @param maxBytes - Largest response body in bytes.
 * @returns The context with the IDs that fit, in order.
 */
export function fitCostLimitedWorkItemIds(
  context: AgentContext,
  workItemIds: string[],
  maxBytes = AGENT_CONTEXT_MAX_RESPONSE_BYTES,
): AgentContext {
  const encoder = new TextEncoder()
  let bytes = encoder.encode(JSON.stringify({ ...context, costLimitedWorkItemIds: [] })).length
  const fitted: string[] = []
  for (const workItemId of workItemIds) {
    // Each ID adds its JSON string and, after the first, a comma.
    const added = encoder.encode(JSON.stringify(workItemId)).length + (fitted.length === 0 ? 0 : 1)
    if (bytes + added > maxBytes) break
    bytes += added
    fitted.push(workItemId)
  }
  return { ...context, costLimitedWorkItemIds: fitted }
}
