import { readAccessTokenSubject } from '../../auth/session'
import { onSessionDraftsDiscarded } from '../../auth/sessionDrafts'
import { createMutationRequestRunner, type MutationRequestRunner } from '../../shared/api/mutationHeaders'
import {
  createDocumentWorkItemSourceKey,
  type ChecklistWorkItemInput,
  type DocumentWorkItemSource,
} from '../model/checklistWorkItems'
import type { RetainedChecklistWorkItemCreate } from './useChecklistWorkItemCreation'

/**
 * Work Items created for a checklist item or note but not linked to it yet, by signed-in account
 * and element.
 *
 * They live outside any component and are shared by the Document editor and the Project's
 * documents tab, so leaving either one and coming back, or turning to the other, only links the
 * Work Item made before instead of making another. Signing out drops them.
 */
export const unlinkedWorkItems = new Map<string, string>()

/**
 * Runners of Work Item creates, by signed-in account. A create whose response was lost keeps its
 * idempotency context here, so trying again from either screen returns that Work Item instead of
 * making another. Signing out drops them.
 */
const createRunners = new Map<string, MutationRequestRunner>()

/**
 * Requests of creates that are unanswered or whose result is unknown, by signed-in account.
 * Sending one again unchanged reuses its idempotency key, so the Work Item it may have made is
 * returned; a changed title or Team configuration would get a new key and make a second one.
 * Signing out drops them.
 */
const retainedCreates = new Map<string, Map<string, RetainedChecklistWorkItemCreate>>()

/**
 * What the documents tab's dialog showed for those creates, by signed-in account and item, so it
 * shows them locked. Signing out drops them.
 */
export const uncertainCreates = new Map<string, ChecklistWorkItemInput>()

/**
 * Creates still running from the documents tab, by signed-in account and item, from the read of
 * the Document until the Work Item is remembered as not linked. An attempt made meanwhile joins
 * it. Signing out drops them.
 */
export const runningCreates = new Map<string, Promise<string>>()

onSessionDraftsDiscarded(() => {
  unlinkedWorkItems.clear()
  runningCreates.clear()
  createRunners.clear()
  retainedCreates.clear()
  uncertainCreates.clear()
})

/**
 * Names the signed-in account a token belongs to.
 *
 * @param accessToken - Workspace API token.
 * @returns The account key.
 */
function accountKey(accessToken: string) {
  return readAccessTokenSubject(accessToken) ?? accessToken
}

/**
 * Returns the retained create requests of the account a token belongs to.
 *
 * @param accessToken - Workspace API token.
 * @returns The account's requests, made on first use.
 */
export function retainedCreatesFor(accessToken: string) {
  const account = accountKey(accessToken)
  const existing = retainedCreates.get(account)
  if (existing) return existing
  const requests = new Map<string, RetainedChecklistWorkItemCreate>()
  retainedCreates.set(account, requests)
  return requests
}

/**
 * Returns the create runner of the account a token belongs to.
 *
 * @param accessToken - Workspace API token.
 * @returns The account's runner, made on first use.
 */
function createRunnerFor(accessToken: string) {
  const account = accountKey(accessToken)
  const existing = createRunners.get(account)
  if (existing) return existing
  const runner = createMutationRequestRunner()
  createRunners.set(account, runner)
  return runner
}

/**
 * Returns the create options every screen that makes Work Items from Document elements shares,
 * so a create in doubt is sent again under the same idempotency key from any of them.
 *
 * @param accessToken - Workspace API token.
 * @returns The account's runner and retained requests.
 */
export function sharedChecklistWorkItemCreateOptions(accessToken: string) {
  return { mutationRunner: createRunnerFor(accessToken), retainedRequests: retainedCreatesFor(accessToken) }
}

/**
 * Names a checklist item or note for one signed-in account.
 *
 * @param accessToken - Workspace API token.
 * @param source - Checklist item or Whiteboard note.
 * @returns The key of the element's unlinked Work Item.
 */
export function unlinkedKey(accessToken: string, source: DocumentWorkItemSource) {
  return JSON.stringify([accountKey(accessToken), createDocumentWorkItemSourceKey(source)])
}
