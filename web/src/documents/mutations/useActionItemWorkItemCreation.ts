import type { DocumentBlock } from '@mukuroji/contracts'
import { useState } from 'react'
import { applyDocumentOperations, getDocument } from '../api'
import {
  createDocumentWorkItemRelation,
  createDocumentWorkItemSourceKey,
  findDocumentWorkItemId,
  type ChecklistItemSource,
  type ChecklistWorkItemInput,
} from '../model/checklistWorkItems'
import { createDocumentOperationId } from '../model/document'
import { readAccessTokenSubject } from '../../auth/session'
import { onSessionDraftsDiscarded } from '../../auth/sessionDrafts'
import { createMutationRequestRunner, type MutationRequestRunner } from '../../shared/api/mutationHeaders'
import {
  checklistWorkItemCreateKey,
  useChecklistWorkItemCreation,
  type RetainedChecklistWorkItemCreate,
} from './useChecklistWorkItemCreation'

/** Why making a Work Item from an action item failed. */
export type ActionItemWorkItemFailure = 'create' | 'link' | 'already-linked' | 'item-gone' | 'read-only'

/** Error carrying why making a Work Item from an action item failed. */
export class ActionItemWorkItemError extends Error {
  /** Failure kind. */
  readonly failure: ActionItemWorkItemFailure

  /**
   * Creates the error.
   *
   * @param failure - Failure kind.
   */
  constructor(failure: ActionItemWorkItemFailure) {
    super(`Action item Work Item failed: ${failure}`)
    this.name = 'ActionItemWorkItemError'
    this.failure = failure
  }
}

/**
 * Tells whether a Document still has the checklist item an action item was read from.
 *
 * @param blocks - Blocks of the Document as read now.
 * @param source - Checklist item.
 * @returns Whether the block and its item exist.
 */
function hasChecklistItem(blocks: readonly DocumentBlock[], source: ChecklistItemSource) {
  return blocks.some((block) =>
    block.id === source.blockId && block.type === 'checklist' && block.items.some((item) => item.id === source.itemId))
}

/**
 * Work Items created for a checklist item but not linked to it yet, by signed-in account and item.
 *
 * They live outside any component, so leaving the documents tab and coming back only links the
 * Work Item made before instead of making another. Signing out drops them.
 */
const unlinkedWorkItems = new Map<string, string>()

/**
 * Runners of Work Item creates, by signed-in account. A create whose response was lost keeps its
 * idempotency context here, so trying again after leaving the tab returns that Work Item instead
 * of making another. Signing out drops them.
 */
const createRunners = new Map<string, MutationRequestRunner>()

/**
 * Requests of creates whose result is unknown, by signed-in account. Sending one again unchanged
 * reuses its idempotency key, so the Work Item it may have made is returned; a changed title or
 * Team configuration would get a new key and make a second one. Signing out drops them.
 */
const retainedCreates = new Map<string, Map<string, RetainedChecklistWorkItemCreate>>()

/**
 * What the dialog showed for those creates, by signed-in account and item, so it shows them
 * locked. Signing out drops them.
 */
const uncertainCreates = new Map<string, ChecklistWorkItemInput>()

/**
 * Creates still running, by signed-in account and item, from the read of the Document until the
 * Work Item is remembered as not linked. An attempt made meanwhile joins it. Signing out drops
 * them.
 */
const runningCreates = new Map<string, Promise<string>>()
onSessionDraftsDiscarded(() => {
  unlinkedWorkItems.clear()
  runningCreates.clear()
  createRunners.clear()
  retainedCreates.clear()
  uncertainCreates.clear()
})

/**
 * Returns the retained create requests of the account a token belongs to.
 *
 * @param accessToken - Workspace API token.
 * @returns The account's requests, made on first use.
 */
function retainedCreatesFor(accessToken: string) {
  const account = readAccessTokenSubject(accessToken) ?? accessToken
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
  const account = readAccessTokenSubject(accessToken) ?? accessToken
  const existing = createRunners.get(account)
  if (existing) return existing
  const runner = createMutationRequestRunner()
  createRunners.set(account, runner)
  return runner
}

/**
 * Names a checklist item for one signed-in account.
 *
 * @param accessToken - Workspace API token.
 * @param source - Checklist item.
 * @returns The key of the item's unlinked Work Item.
 */
function unlinkedKey(accessToken: string, source: ChecklistItemSource) {
  return JSON.stringify([readAccessTokenSubject(accessToken) ?? accessToken, createDocumentWorkItemSourceKey(source)])
}

/** Options of {@link useActionItemWorkItemCreation}. */
export type UseActionItemWorkItemCreationOptions = {
  /** Workspace API token. */
  accessToken?: string
  /** Client ID sent with Document operations. */
  clientId: string
}

/**
 * Makes a Work Item from a Document checklist item shown outside the editor, such as on a
 * Project's documents tab, and links it back to the item the same way the editor does.
 *
 * The Document is read again before linking, so the link applies to its latest revision. When
 * the item was already linked by someone else, the new Work Item is not linked over it. A Work
 * Item created but not linked is remembered for its item and account beyond this screen, so the
 * next attempt only links it.
 *
 * @param options - API token and the Document client ID.
 * @returns The create action.
 */
export function useActionItemWorkItemCreation({ accessToken, clientId }: UseActionItemWorkItemCreationOptions) {
  const { createWorkItem } = useChecklistWorkItemCreation({
    accessToken,
    errorMessage: 'create',
    ...(accessToken
      ? { mutationRunner: createRunnerFor(accessToken), retainedRequests: retainedCreatesFor(accessToken) }
      : {}),
  })
  const [mutationRunner] = useState(createMutationRequestRunner)
  // The Map is outside React; this count changes with it, so the dialog rerenders into its
  // link-only mode as soon as a Work Item is created but not linked.
  const [, setUnlinkedVersion] = useState(0)

  /**
   * Remembers a Work Item created for an item but not linked to it yet.
   *
   * @param key - Checklist item key.
   * @param workItemId - Created Work Item.
   */
  const rememberUnlinked = (key: string, workItemId: string) => {
    unlinkedWorkItems.set(key, workItemId)
    setUnlinkedVersion((version) => version + 1)
  }

  /**
   * Forgets the unlinked Work Item of an item.
   *
   * @param key - Checklist item key.
   */
  const forgetUnlinked = (key: string) => {
    if (unlinkedWorkItems.delete(key)) setUnlinkedVersion((version) => version + 1)
  }

  /**
   * Checks the item can take a Work Item, creates one, and remembers it as not linked yet.
   *
   * @param token - Workspace API token.
   * @param key - Checklist item key for the account.
   * @param source - Checklist item.
   * @param input - Team, Project, title, owner, and deadline.
   * @returns Canonical ID of the created Work Item.
   * @throws ActionItemWorkItemError for each failure kind.
   */
  const createForItem = async (
    token: string,
    key: string,
    source: ChecklistItemSource,
    input: ChecklistWorkItemInput,
  ): Promise<string> => {
    const current = await getDocument(token, source.documentId).catch(() => {
      throw new ActionItemWorkItemError('create')
    })
    if (findDocumentWorkItemId(current.relations, source)) throw new ActionItemWorkItemError('already-linked')
    // Without edit access the link would be refused, so no Work Item is made for it.
    if (!current.capabilities.canEdit) throw new ActionItemWorkItemError('read-only')
    // A link to a checklist item that is gone is refused, so no Work Item is made for it.
    if ((current.kind !== 'page' && current.kind !== 'template') || !hasChecklistItem(current.blocks, source)) throw new ActionItemWorkItemError('item-gone')
    const sent = uncertainCreates.get(key) ?? input
    // Kept before sending, so a dialog opened again while the create is unanswered shows this
    // input locked and sends it again rather than a changed one. The open dialog is not
    // rerendered for it, so it does not call its own pending create a retry.
    uncertainCreates.set(key, sent)
    const workItemId = await createWorkItem(source, sent).catch(() => {
      // The create hook drops the request only when it is known to have made nothing; the
      // dialog then lets the input be changed again, and otherwise shows it locked.
      if (!retainedCreatesFor(token).has(checklistWorkItemCreateKey(source))) uncertainCreates.delete(key)
      setUnlinkedVersion((version) => version + 1)
      throw new ActionItemWorkItemError('create')
    })
    uncertainCreates.delete(key)
    rememberUnlinked(key, workItemId)
    return workItemId
  }

  /**
   * Creates the Work Item and links it to the checklist item.
   *
   * @param source - Checklist item.
   * @param input - Team, Project, title, owner, and deadline.
   * @returns Canonical ID of the Work Item.
   * @throws ActionItemWorkItemError for each failure kind.
   */
  const createFromActionItem = async (source: ChecklistItemSource, input: ChecklistWorkItemInput): Promise<string> => {
    if (!accessToken) throw new ActionItemWorkItemError('create')
    const key = unlinkedKey(accessToken, source)
    let workItemId = unlinkedWorkItems.get(key)
    if (!workItemId) {
      // A create still running for the item, from this screen or one left meanwhile, is joined
      // rather than started again, so its Work Item is linked instead of a second one made.
      const running = runningCreates.get(key)
      const phase = running ?? createForItem(accessToken, key, source, input)
      if (!running) {
        runningCreates.set(key, phase)
        void phase.catch(() => undefined).finally(() => {
          if (runningCreates.get(key) === phase) runningCreates.delete(key)
        })
      }
      workItemId = await phase
    }
    const linkedWorkItemId = workItemId
    try {
      const latest = await getDocument(accessToken, source.documentId)
      const existing = findDocumentWorkItemId(latest.relations, source)
      if (existing && existing !== linkedWorkItemId) {
        forgetUnlinked(key)
        throw new ActionItemWorkItemError('already-linked')
      }
      // The item may have been removed since the Work Item was made; the Work Item is kept for
      // the next attempt rather than linked to an item that no longer shows it.
      if (!existing && ((latest.kind !== 'page' && latest.kind !== 'template') || !hasChecklistItem(latest.blocks, source))) {
        throw new ActionItemWorkItemError('item-gone')
      }
      if (!existing) {
        const operations = [{
          operationId: createDocumentOperationId(),
          relation: createDocumentWorkItemRelation(source, linkedWorkItemId, new Date()),
          type: 'upsert-relation' as const,
        }]
        await mutationRunner.run(
          `action-item:link:${createDocumentWorkItemSourceKey(source)}`,
          linkedWorkItemId,
          (context) => applyDocumentOperations(
            accessToken,
            source.documentId,
            { baseRevision: latest.revision, clientId, operations },
            context,
          ),
        )
      }
    } catch (error) {
      if (error instanceof ActionItemWorkItemError) throw error
      throw new ActionItemWorkItemError('link')
    }
    forgetUnlinked(key)
    return linkedWorkItemId
  }

  /**
   * Tells whether a Work Item was created for the item but not yet linked to it.
   *
   * @param source - Checklist item.
   * @returns Whether only the link remains.
   */
  const isLinkPending = (source: ChecklistItemSource) =>
    accessToken !== undefined && unlinkedWorkItems.has(unlinkedKey(accessToken, source))

  /**
   * Returns what a create of the item whose result is unknown sent, to be sent again unchanged.
   *
   * @param source - Checklist item.
   * @returns The input of that create, or undefined when no create of the item is in doubt.
   */
  const uncertainCreateInput = (source: ChecklistItemSource) =>
    accessToken === undefined ? undefined : uncertainCreates.get(unlinkedKey(accessToken, source))

  return { createFromActionItem, isLinkPending, uncertainCreateInput }
}
