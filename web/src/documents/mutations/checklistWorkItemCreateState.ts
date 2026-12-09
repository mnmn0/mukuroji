import { readAccessTokenSubject } from '../../auth/session'
import { onSessionDraftsDiscarded } from '../../auth/sessionDrafts'
import { createMutationRequestRunner, type MutationRequestRunner } from '../../shared/api/mutationHeaders'
import {
  createDocumentWorkItemSourceKey,
  type ChecklistWorkItemInput,
  type DocumentWorkItemSource,
} from '../model/checklistWorkItems'
import { checklistWorkItemCreateKey, type RetainedChecklistWorkItemCreate } from './useChecklistWorkItemCreation'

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
 * What the dialog showed for those creates, by signed-in account and element, so the dialog on
 * either screen shows them locked. Signing out drops them.
 */
export const uncertainCreates = new Map<string, ChecklistWorkItemInput>()

/**
 * Creates still running, by signed-in account and element, from either screen's read of the
 * Document before creating until the Work Item is created. An attempt made meanwhile on either
 * screen joins it. Signing out drops them.
 */
const runningCreates = new Map<string, Promise<string>>()

/**
 * Counts sign-outs, so an attempt that settles after one does not touch the maps of the session
 * that follows, even for the same account.
 */
let sessionGeneration = 0

onSessionDraftsDiscarded(() => {
  sessionGeneration += 1
  unlinkedWorkItems.clear()
  runningCreates.clear()
  createRunners.clear()
  retainedCreates.clear()
  uncertainCreates.clear()
})

/**
 * Returns the current sign-in session, to be passed back when an attempt that began in it
 * remembers or forgets its unlinked Work Item.
 *
 * @returns The session's generation.
 */
export function currentChecklistWorkItemSession() {
  return sessionGeneration
}

/**
 * Remembers a Work Item created for an element but not linked to it yet, unless the attempt
 * began before a sign-out.
 *
 * @param key - The element's key from {@link unlinkedKey}.
 * @param workItemId - Created Work Item.
 * @param session - Session the attempt began in, from {@link currentChecklistWorkItemSession}.
 * @returns Whether it was remembered.
 */
export function rememberUnlinkedWorkItem(key: string, workItemId: string, session: number) {
  if (session !== sessionGeneration) return false
  unlinkedWorkItems.set(key, workItemId)
  return true
}

/**
 * Forgets the unlinked Work Item of an element once it is linked, unless the attempt began
 * before a sign-out.
 *
 * @param key - The element's key from {@link unlinkedKey}.
 * @param session - Session the attempt began in, from {@link currentChecklistWorkItemSession}.
 * @returns Whether one was forgotten.
 */
export function forgetUnlinkedWorkItem(key: string, session: number) {
  return session === sessionGeneration && unlinkedWorkItems.delete(key)
}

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

/**
 * Joins the create still running for an element, or starts one that later attempts on either
 * screen join until it settles.
 *
 * @param key - The element's key from {@link unlinkedKey}, or undefined when signed out.
 * @param create - Starts the create and resolves to the Work Item ID.
 * @returns The Work Item ID of the running or started create.
 */
export function joinOrStartChecklistWorkItemCreate(key: string | undefined, create: () => Promise<string>) {
  if (key === undefined) return create()
  const running = runningCreates.get(key)
  if (running) return running
  const phase = create()
  runningCreates.set(key, phase)
  const clear = () => {
    if (runningCreates.get(key) === phase) runningCreates.delete(key)
  }
  phase.then(clear, clear)
  return phase
}

/**
 * Sends a create while keeping its input as the element's create in doubt, so the dialog on
 * either screen shows it locked until the create is known to have made nothing or a Work Item.
 * An input already kept for the element is sent instead of the given one.
 *
 * @param accessToken - Workspace API token.
 * @param source - Checklist item or Whiteboard note.
 * @param input - Input from the dialog.
 * @param create - Sends the create for the input and resolves to the Work Item ID.
 * @returns The Work Item ID.
 */
export async function createKeepingUncertainInput(
  accessToken: string,
  source: DocumentWorkItemSource,
  input: ChecklistWorkItemInput,
  create: (sent: ChecklistWorkItemInput) => Promise<string>,
) {
  const key = unlinkedKey(accessToken, source)
  const sent = uncertainCreates.get(key) ?? input
  uncertainCreates.set(key, sent)
  try {
    const workItemId = await create(sent)
    // Only this attempt's input is dropped; one kept by a later attempt, such as after signing
    // out and in again, stays.
    if (uncertainCreates.get(key) === sent) uncertainCreates.delete(key)
    return workItemId
  } catch (error) {
    // The create hook drops the request only when it is known to have made nothing; the dialog
    // then lets the input be changed again, and otherwise shows it locked.
    if (!retainedCreatesFor(accessToken).has(checklistWorkItemCreateKey(source)) && uncertainCreates.get(key) === sent) {
      uncertainCreates.delete(key)
    }
    throw error
  }
}
