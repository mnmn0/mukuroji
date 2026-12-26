import { createHash } from 'node:crypto'
import { stableDigestStringify } from '../../../../api/shared/value-guards'

/**
 * Deterministic identity of a Work Item create sent from the Web app with an Idempotency-Key.
 */
export type WebWorkItemCreateIdentity = {
  /** Work Item ID that the same key, actor and Team always create. */
  issueId: string
  /** Digest of the request, so a retry with another body under the same key is refused. */
  requestDigest: string
}

/** Validated request facts that decide which Work Item a create with an Idempotency-Key makes. */
export type WebWorkItemCreateIdentityCommand = {
  /** Workspace of the signed-in member. */
  workspaceId: string
  /** Member who creates the Work Item. */
  actorUserId: string
  /** Idempotency-Key header; without one, creates are not replayable. */
  idempotencyKey: string | undefined
  /** Team that owns the Work Item. */
  teamId: string
  /**
   * Document element the Work Item is made from (ADR 0151). It is part of the identity, so one key
   * used for another element names another create instead of reusing a key whose first send
   * returned a Work Item someone else made.
   */
  documentSourceKey?: string
  /** Public create fields as the client sent them. */
  input: unknown
}

/**
 * Derives the Work Item ID and request digest of a create retried with the same Idempotency-Key.
 *
 * A retry after a lost response then finds the Work Item the first request created and
 * returns it, instead of failing on the audit event the first request already wrote.
 *
 * @param command - Validated request facts of the create.
 * @returns The identity, or undefined when the request has no Idempotency-Key.
 */
export function deriveWebWorkItemCreateIdentity(
  command: WebWorkItemCreateIdentityCommand,
): WebWorkItemCreateIdentity | undefined {
  if (!command.idempotencyKey) return undefined
  const requestIdentity = [
    'web-work-item-v1',
    command.workspaceId,
    command.actorUserId,
    command.idempotencyKey,
    command.teamId,
    ...(command.documentSourceKey === undefined ? [] : [command.documentSourceKey]),
  ].join('\n')
  const identityDigest = createHash('sha256').update(requestIdentity).digest('hex')
  const requestDigest = createHash('sha256')
    .update(`${requestIdentity}\n${stableDigestStringify(command.input)}`)
    .digest('hex')
  return { issueId: `web-${identityDigest.slice(0, 48)}`, requestDigest }
}

/** Minimal shape of a stored create that the replay reads. */
export type ReplayableWorkItemCreate = {
  /** The Work Item the first send stored. */
  issue: {
    /** Team-local Work Item ID. */
    id: string
    /** Project the Work Item belongs to, when any. */
    assignedProjectId?: string | undefined
  }
}

/** Ports the replay of an idempotent Work Item create uses. */
export type ReplayIdempotentWorkItemCreatePorts<TStored extends ReplayableWorkItemCreate, TResponse> = {
  /**
   * Finds the create the first send stored under the identity.
   *
   * @param identity - Identity derived from the Idempotency-Key.
   * @returns The stored create, or undefined when none was stored; rejects on a body mismatch.
   */
  findStoredCreate(identity: WebWorkItemCreateIdentity): Promise<TStored | undefined>
  /**
   * Requires that the creator may still read the stored Work Item.
   *
   * @param assignedProjectId - Project the stored Work Item belongs to, when any.
   */
  requireReadable(assignedProjectId: string | undefined): Promise<void>
  /**
   * Builds the response the first send would have returned.
   *
   * @param stored - The stored create.
   * @returns The response for the retry.
   */
  present(stored: TStored): Promise<TResponse>
  /**
   * Restores the search projection the first send may have missed, without failing the retry.
   *
   * @param workItemId - Team-local Work Item ID.
   */
  repairSearchProjection(workItemId: string): Promise<void>
}

/**
 * Returns the Work Item a retried create already stored, before the Team's current settings are
 * checked again, because those settings (an archived type, a closed Project) may have changed
 * since that Work Item was made.
 *
 * @param identity - Identity of the create, or undefined when it has no Idempotency-Key.
 * @param ports - Storage, authorization, presentation and projection ports.
 * @returns The replayed response, or undefined when the create must run as a new one.
 */
export async function replayIdempotentWorkItemCreate<TStored extends ReplayableWorkItemCreate, TResponse>(
  identity: WebWorkItemCreateIdentity | undefined,
  ports: ReplayIdempotentWorkItemCreatePorts<TStored, TResponse>,
): Promise<TResponse | undefined> {
  if (!identity) return undefined
  const stored = await ports.findStoredCreate(identity)
  if (!stored) return undefined
  await ports.requireReadable(stored.issue.assignedProjectId)
  const response = await ports.present(stored)
  // The retry restores a projection the first send missed from the Work Item as stored now.
  await ports.repairSearchProjection(stored.issue.id)
  return response
}
