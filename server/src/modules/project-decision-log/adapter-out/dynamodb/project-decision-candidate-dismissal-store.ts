import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb'
import { isProjectDecisionCandidateId } from '@mukuroji/contracts'
import { ProjectDataError } from '../../../directory'
import {
  PROJECT_DECISION_CANDIDATE_DISMISSALS_MAX,
  type ProjectDecisionCandidateDismissal,
  type ProjectDecisionCandidateDismissalStore,
} from '../../application/project-decision-candidates'
import type { ProjectDecisionLogScope } from '../../application/project-decision-log-use-cases'

/** Planning-table record type of a Project's dismissed decision candidates. */
const ENTRY_TYPE = 'project-decision-candidate-dismissals'
/** Schema version of the dismissal row. */
const SCHEMA_VERSION = 1
/** DynamoDB condition check that pins the caller's authorization in the dismissal transaction. */
type CallerAuthorizationCheck = NonNullable<TransactWriteCommandInput['TransactItems']>[number]

/** Attempts of one dismissal when another dismissal changed the row in between. */
const WRITE_ATTEMPTS = 3

/**
 * Builds the record key of a Project's dismissal row. It does not start with `PROJECT_DECISION#`,
 * so the Team decision log query, which treats unknown keys under that prefix as broken, never
 * reads it.
 *
 * @param scope - Team and Project.
 * @returns The record key.
 */
function dismissalKey(scope: Pick<ProjectDecisionLogScope, 'teamId' | 'projectId'>) {
  return `PROJECT_DECISION_CANDIDATES#${encodeURIComponent(scope.teamId)}#${encodeURIComponent(scope.projectId)}`
}

/**
 * Tells whether a value is an ISO time exactly as `Date#toISOString` writes it, so a date that
 * does not exist, such as February 30, is refused rather than rolled over.
 *
 * @param value - Stored value.
 * @returns Whether it is a valid stored time.
 */
function isStoredTime(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const time = Date.parse(value)
  return !Number.isNaN(time) && new Date(time).toISOString() === value
}

/**
 * Reads the dismissals map of a stored row, refusing a row that belongs to another scope or holds
 * values the store never writes.
 *
 * @param row - Raw row, or `undefined`.
 * @param scope - Team and Project the row was read for.
 * @returns Dismissal time by candidate ID, and the row revision (0 without a row).
 * @throws ProjectDataError 502 for a malformed row.
 */
function readDismissals(
  row: Record<string, unknown> | undefined,
  scope: Pick<ProjectDecisionLogScope, 'teamId' | 'projectId'>,
): { dismissals: Map<string, string>, revision: number } {
  if (!row) return { dismissals: new Map(), revision: 0 }
  const { dismissals, revision } = row
  // A row of another schema version or scope is not read as this one, nor rewritten over.
  if (
    row.entryType !== ENTRY_TYPE ||
    row.schemaVersion !== SCHEMA_VERSION ||
    row.teamId !== scope.teamId ||
    row.projectId !== scope.projectId ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    !isStoredTime(row.updatedAt) ||
    typeof dismissals !== 'object' ||
    dismissals === null ||
    Array.isArray(dismissals)
  ) {
    throw corruptRow()
  }
  const map = new Map<string, string>()
  for (const [id, at] of Object.entries(dismissals)) {
    if (!isProjectDecisionCandidateId(id) || !isStoredTime(at)) throw corruptRow()
    map.set(id, at)
  }
  return { dismissals: map, revision }
}

/**
 * Lists the dismissals still in force.
 *
 * @param dismissals - Dismissal time by candidate ID.
 * @param keepAfter - ISO time before which a dismissal has lapsed.
 * @returns IDs dismissed at or after `keepAfter`.
 */
function activeDismissals(dismissals: ReadonlyMap<string, string>, keepAfter: string) {
  return new Set([...dismissals].filter(([, at]) => at >= keepAfter).map(([id]) => id))
}

/**
 * Adds a dismissal, dropping those before the window and the oldest beyond the limit.
 *
 * @param dismissals - Current dismissals.
 * @param candidateId - New dismissal.
 * @param now - ISO time of the new dismissal.
 * @param keepAfter - ISO time before which dismissals are dropped.
 * @returns The dismissals to store.
 */
export function addProjectDecisionCandidateDismissal(
  dismissals: ReadonlyMap<string, string>,
  candidateId: string,
  now: string,
  keepAfter: string,
): Map<string, string> {
  const kept = [...dismissals]
    .filter(([id, at]) => id !== candidateId && at >= keepAfter)
    .sort(([, left], [, right]) => right.localeCompare(left))
    .slice(0, PROJECT_DECISION_CANDIDATE_DISMISSALS_MAX - 1)
  return new Map([[candidateId, now], ...kept])
}

/**
 * Creates the error for a malformed dismissal row.
 *
 * @returns The error.
 */
function corruptRow() {
  return new ProjectDataError(502, 'ProjectDecisionCandidatesCorruptState', 'The stored decision candidate dismissals are invalid.')
}

/**
 * Reads the cancellation reason codes of a cancelled transaction.
 *
 * @param error - Thrown SDK error.
 * @returns The codes in transaction order, or `undefined` for any other error.
 */
function readCancellationCodes(error: unknown): (string | undefined)[] | undefined {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('name' in error) ||
    error.name !== 'TransactionCanceledException' ||
    !('CancellationReasons' in error) ||
    !Array.isArray(error.CancellationReasons)
  ) {
    return undefined
  }
  return error.CancellationReasons.map((reason: unknown) =>
    typeof reason === 'object' && reason !== null && 'Code' in reason ? String(reason.Code) : undefined)
}

/**
 * Maps a storage failure to a retryable error.
 *
 * @param error - Thrown error.
 * @returns Never; always throws.
 */
function storageFailure(error: unknown): never {
  if (error instanceof ProjectDataError) throw error
  throw new ProjectDataError(503, 'ProjectDecisionCandidatesUnavailable', 'Decision candidates are temporarily unavailable.')
}

/**
 * Refuses a dismissal without fences, which would commit without rechecking the caller.
 *
 * @param checks - Caller fences.
 * @throws ProjectDataError 503 when there are none.
 */
function requireCallerAuthorization(checks: readonly unknown[]) {
  if (checks.length === 0) {
    throw new ProjectDataError(503, 'ProjectDecisionLogAuthorizationUnavailable', 'Caller authorization is unavailable.')
  }
}

/** Keeps a Project's dismissed decision candidates in one Planning-table row (ADR 0133). */
export class DynamoDbProjectDecisionCandidateDismissalStore implements ProjectDecisionCandidateDismissalStore<CallerAuthorizationCheck> {
  /** Existing Planning table name. */
  private readonly tableName: string
  /** Injected document client. */
  private readonly client: DynamoDBDocumentClient

  /**
   * Creates the store.
   *
   * @param tableName - Existing Planning table.
   * @param client - Configured document client.
   */
  constructor(tableName: string, client: DynamoDBDocumentClient) {
    this.tableName = tableName
    this.client = client
  }

  /**
   * Reads the dismissed candidate IDs of a Project that are still in force.
   *
   * @param scope - Team and Project.
   * @param keepAfter - ISO time before which a dismissal has lapsed.
   * @returns Dismissed IDs.
   */
  async listDismissedCandidateIds(scope: ProjectDecisionLogScope, keepAfter: string): Promise<Set<string>> {
    return activeDismissals((await this.read(scope, false)).dismissals, keepAfter)
  }

  /**
   * Adds one dismissal with a revision check and the caller's fences in one transaction, retrying
   * when another dismissal won the race.
   *
   * @param scope - Team and Project.
   * @param dismissal - Candidate, times, and fences.
   * @throws ProjectDataError 409 when the caller lost access before the write committed.
   */
  async dismissCandidate(scope: ProjectDecisionLogScope, dismissal: ProjectDecisionCandidateDismissal<CallerAuthorizationCheck>): Promise<void> {
    const { candidateId, now, keepAfter, callerAuthorization } = dismissal
    requireCallerAuthorization(callerAuthorization)
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
      const { dismissals, revision } = await this.read(scope, true)
      const next = addProjectDecisionCandidateDismissal(dismissals, candidateId, now, keepAfter)
      try {
        await this.client.send(new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  workspaceId: scope.workspaceId,
                  recordKey: dismissalKey(scope),
                  entryType: ENTRY_TYPE,
                  schemaVersion: SCHEMA_VERSION,
                  teamId: scope.teamId,
                  projectId: scope.projectId,
                  dismissals: Object.fromEntries(next),
                  revision: revision + 1,
                  updatedAt: now,
                },
                ...(revision === 0
                  ? { ConditionExpression: 'attribute_not_exists(recordKey)' }
                  : {
                      ConditionExpression: '#revision = :revision',
                      ExpressionAttributeNames: { '#revision': 'revision' },
                      ExpressionAttributeValues: { ':revision': revision },
                    }),
              },
            },
            ...callerAuthorization,
          ],
        }))
        return
      } catch (error) {
        const codes = readCancellationCodes(error)
        if (!codes || codes.length !== 1 + callerAuthorization.length) storageFailure(error)
        const fences = codes.slice(1)
        if (fences.includes('ConditionalCheckFailed')) {
          throw new ProjectDataError(409, 'ProjectDecisionCandidateConflict', 'Your access to the Project changed. Reload and try again.')
        }
        // Only a lost revision race with every fence confirmed is tried again.
        if (codes[0] !== 'ConditionalCheckFailed' || !fences.every((code) => code === 'None')) storageFailure(error)
      }
    }
    throw new ProjectDataError(503, 'ProjectDecisionCandidatesBusy', 'Another change was saved at the same time. Try again.')
  }

  /**
   * Reads the dismissal row.
   *
   * @param scope - Team and Project.
   * @param consistentRead - Whether to read strongly consistent.
   * @returns Dismissals and revision.
   */
  private async read(scope: ProjectDecisionLogScope, consistentRead: boolean) {
    const { Item: row } = await this.client
      .send(new GetCommand({
        TableName: this.tableName,
        Key: { workspaceId: scope.workspaceId, recordKey: dismissalKey(scope) },
        ConsistentRead: consistentRead,
      }))
      .catch((error: unknown) => storageFailure(error))
    return readDismissals(row, scope)
  }
}

/** Isolated dismissal store for route and application tests. */
export class InMemoryProjectDecisionCandidateDismissalStore implements ProjectDecisionCandidateDismissalStore<unknown> {
  /** Dismissals keyed by Workspace and row key. */
  private readonly rows = new Map<string, Map<string, string>>()

  /**
   * Reads the dismissed candidate IDs of a Project that are still in force.
   *
   * @param scope - Team and Project.
   * @param keepAfter - ISO time before which a dismissal has lapsed.
   * @returns Dismissed IDs.
   */
  async listDismissedCandidateIds(scope: ProjectDecisionLogScope, keepAfter: string): Promise<Set<string>> {
    return activeDismissals(this.rows.get(`${scope.workspaceId}\n${dismissalKey(scope)}`) ?? new Map(), keepAfter)
  }

  /**
   * Adds one dismissal.
   *
   * @param scope - Team and Project.
   * @param dismissal - Candidate, times, and fences.
   */
  async dismissCandidate(scope: ProjectDecisionLogScope, dismissal: ProjectDecisionCandidateDismissal<unknown>): Promise<void> {
    requireCallerAuthorization(dismissal.callerAuthorization)
    const key = `${scope.workspaceId}\n${dismissalKey(scope)}`
    this.rows.set(key, addProjectDecisionCandidateDismissal(this.rows.get(key) ?? new Map(), dismissal.candidateId, dismissal.now, dismissal.keepAfter))
  }
}
