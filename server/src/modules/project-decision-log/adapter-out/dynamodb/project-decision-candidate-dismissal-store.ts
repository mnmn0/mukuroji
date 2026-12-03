import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { isProjectDecisionCandidateId } from '@mukuroji/contracts'
import { ProjectDataError } from '../../../directory'
import {
  PROJECT_DECISION_CANDIDATE_DISMISSALS_MAX,
  type ProjectDecisionCandidateDismissalStore,
} from '../../application/project-decision-candidates'
import type { ProjectDecisionLogScope } from '../../application/project-decision-log-use-cases'

/** Planning-table record type of a Project's dismissed decision candidates. */
const ENTRY_TYPE = 'project-decision-candidate-dismissals'
/** Schema version of the dismissal row. */
const SCHEMA_VERSION = 1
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
 * Reads the dismissals map of a stored row.
 *
 * @param row - Raw row, or `undefined`.
 * @returns Dismissal time by candidate ID, and the row revision (0 without a row).
 * @throws ProjectDataError 502 for a malformed row.
 */
function readDismissals(row: Record<string, unknown> | undefined): { dismissals: Map<string, string>, revision: number } {
  if (!row) return { dismissals: new Map(), revision: 0 }
  const { dismissals, revision } = row
  if (
    row.entryType !== ENTRY_TYPE ||
    typeof revision !== 'number' ||
    !Number.isInteger(revision) ||
    typeof dismissals !== 'object' ||
    dismissals === null ||
    Array.isArray(dismissals)
  ) {
    throw corruptRow()
  }
  const map = new Map<string, string>()
  for (const [id, at] of Object.entries(dismissals)) {
    if (!isProjectDecisionCandidateId(id) || typeof at !== 'string') throw corruptRow()
    map.set(id, at)
  }
  return { dismissals: map, revision }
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
 * Tells whether a DynamoDB error is a failed condition.
 *
 * @param error - Thrown SDK error.
 * @returns Whether the condition failed.
 */
function isConditionFailure(error: unknown) {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'ConditionalCheckFailedException'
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

/** Keeps a Project's dismissed decision candidates in one Planning-table row (ADR 0133). */
export class DynamoDbProjectDecisionCandidateDismissalStore implements ProjectDecisionCandidateDismissalStore {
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
   * Reads the dismissed candidate IDs of a Project.
   *
   * @param scope - Team and Project.
   * @returns Dismissed IDs.
   */
  async listDismissedCandidateIds(scope: ProjectDecisionLogScope): Promise<Set<string>> {
    return new Set((await this.read(scope, false)).dismissals.keys())
  }

  /**
   * Adds one dismissal with a revision check, retrying when another dismissal won the race.
   *
   * @param scope - Team and Project.
   * @param candidateId - Dismissed candidate.
   * @param now - ISO time of the dismissal.
   * @param keepAfter - ISO time before which dismissals are dropped.
   */
  async dismissCandidate(scope: ProjectDecisionLogScope, candidateId: string, now: string, keepAfter: string): Promise<void> {
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
      const { dismissals, revision } = await this.read(scope, true)
      const next = addProjectDecisionCandidateDismissal(dismissals, candidateId, now, keepAfter)
      try {
        await this.client.send(new PutCommand({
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
        }))
        return
      } catch (error) {
        if (!isConditionFailure(error)) storageFailure(error)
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
    return readDismissals(row)
  }
}

/** Isolated dismissal store for route and application tests. */
export class InMemoryProjectDecisionCandidateDismissalStore implements ProjectDecisionCandidateDismissalStore {
  /** Dismissals keyed by Workspace and row key. */
  private readonly rows = new Map<string, Map<string, string>>()

  /**
   * Reads the dismissed candidate IDs of a Project.
   *
   * @param scope - Team and Project.
   * @returns Dismissed IDs.
   */
  async listDismissedCandidateIds(scope: ProjectDecisionLogScope): Promise<Set<string>> {
    return new Set(this.rows.get(`${scope.workspaceId}\n${dismissalKey(scope)}`)?.keys())
  }

  /**
   * Adds one dismissal.
   *
   * @param scope - Team and Project.
   * @param candidateId - Dismissed candidate.
   * @param now - ISO time of the dismissal.
   * @param keepAfter - ISO time before which dismissals are dropped.
   */
  async dismissCandidate(scope: ProjectDecisionLogScope, candidateId: string, now: string, keepAfter: string): Promise<void> {
    const key = `${scope.workspaceId}\n${dismissalKey(scope)}`
    this.rows.set(key, addProjectDecisionCandidateDismissal(this.rows.get(key) ?? new Map(), candidateId, now, keepAfter))
  }
}
