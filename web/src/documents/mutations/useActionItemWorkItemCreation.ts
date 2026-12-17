import { useState } from 'react'
import { applyDocumentOperations, getDocument } from '../api'
import {
  createDocumentWorkItemRelation,
  createDocumentWorkItemSourceKey,
  findDocumentWorkItemId,
  hasDocumentWorkItemSource,
  type ChecklistItemSource,
  type ChecklistWorkItemInput,
} from '../model/checklistWorkItems'
import { createDocumentOperationId } from '../model/document'
import { createMutationRequestRunner } from '../../shared/api/mutationHeaders'
import { DocumentsApiError } from '../api/errors'
import {
  ChecklistWorkItemCreateRunningError,
  createKeepingUncertainInput,
  currentChecklistWorkItemSession,
  forgetUnlinkedWorkItem,
  canSendChecklistWorkItemRequest,
  isCurrentChecklistWorkItemSession,
  joinOrStartChecklistWorkItemCreate,
  rememberUnlinkedWorkItem,
  sharedChecklistWorkItemCreateOptions,
  uncertainCreates,
  unlinkedKey,
  unlinkedWorkItems,
} from './checklistWorkItemCreateState'
import { useChecklistWorkItemCreation } from './useChecklistWorkItemCreation'

/** Why making a Work Item from an action item failed. */
export type ActionItemWorkItemFailure = 'create' | 'link' | 'already-linked' | 'item-gone' | 'read-only' | 'in-progress'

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
    ...(accessToken ? sharedChecklistWorkItemCreateOptions(accessToken) : {}),
  })
  const [mutationRunner] = useState(createMutationRequestRunner)
  // The Map is outside React; this count changes with it, so the dialog rerenders into its
  // link-only mode as soon as a Work Item is created but not linked.
  const [, setUnlinkedVersion] = useState(0)

  /**
   * Remembers a Work Item created for an item but not linked to it yet, unless the attempt began
   * before a sign-out.
   *
   * @param key - Checklist item key.
   * @param workItemId - Created Work Item.
   * @param session - Session the attempt began in.
   */
  const rememberUnlinked = (key: string, workItemId: string, session: number) => {
    if (rememberUnlinkedWorkItem(key, workItemId, session)) setUnlinkedVersion((version) => version + 1)
  }

  /**
   * Forgets the unlinked Work Item of an item, unless the attempt began before a sign-out.
   *
   * @param key - Checklist item key.
   * @param session - Session the attempt began in.
   */
  const forgetUnlinked = (key: string, session: number) => {
    if (forgetUnlinkedWorkItem(key, session)) setUnlinkedVersion((version) => version + 1)
  }

  /**
   * Checks the item can take a Work Item, creates one, and remembers it as not linked yet.
   *
   * @param token - Workspace API token.
   * @param key - Checklist item key for the account.
   * @param source - Checklist item.
   * @param input - Team, Project, title, owner, and deadline.
   * @param session - Sign-in session the attempt began in.
   * @returns Canonical ID of the created Work Item.
   * @throws ActionItemWorkItemError for each failure kind.
   */
  const createForItem = async (
    token: string,
    key: string,
    source: ChecklistItemSource,
    input: ChecklistWorkItemInput,
    session: number,
  ): Promise<string> => {
    if (!isCurrentChecklistWorkItemSession(session)) throw new ActionItemWorkItemError('create')
    // The input is kept before the check, so a dialog opened meanwhile on either screen shows it
    // locked and sends it unchanged rather than other values. The open dialog is not rerendered
    // for it, so it does not call its own pending create a retry.
    const workItemId = await createKeepingUncertainInput(token, source, input, async (sent) => {
      const current = await getDocument(token, source.documentId).catch(() => {
        throw new ActionItemWorkItemError('create')
      })
      if (findDocumentWorkItemId(current.relations, source)) throw new ActionItemWorkItemError('already-linked')
      // Without edit access the link would be refused, so no Work Item is made for it.
      if (!current.capabilities.canEdit) throw new ActionItemWorkItemError('read-only')
      // A link to a checklist item that is gone is refused, so no Work Item is made for it.
      if (!hasDocumentWorkItemSource(current, source)) throw new ActionItemWorkItemError('item-gone')
      // A sign-out during the read, or while the Team's configuration is read before sending, ends
      // the attempt before it creates anything.
      if (!isCurrentChecklistWorkItemSession(session)) throw new ActionItemWorkItemError('create')
      return createWorkItem(source, sent, () => canSendChecklistWorkItemRequest(session, token))
    }).catch((error: unknown) => {
      setUnlinkedVersion((version) => version + 1)
      throw error instanceof ActionItemWorkItemError ? error : new ActionItemWorkItemError('create')
    })
    rememberUnlinked(key, workItemId, session)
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
    const session = currentChecklistWorkItemSession()
    const key = unlinkedKey(accessToken, source)
    let workItemId = unlinkedWorkItems.get(key)
    if (!workItemId) {
      // A create still running for the item, from this screen, one left meanwhile, or the editor,
      // is joined rather than started again, so its Work Item is linked instead of a second one made.
      workItemId = await joinOrStartChecklistWorkItemCreate(key, input, () =>
        createForItem(accessToken, key, source, input, session)).catch((error: unknown) => {
        if (!(error instanceof ChecklistWorkItemCreateRunningError)) throw error
        // The dialog then shows the running create's values locked.
        setUnlinkedVersion((version) => version + 1)
        throw new ActionItemWorkItemError('in-progress')
      })
      // A create joined from the editor was remembered there, not by this screen, so the dialog is
      // drawn again to offer only the link should the link below fail.
      setUnlinkedVersion((version) => version + 1)
    }
    const linkedWorkItemId = workItemId
    try {
      const latest = await getDocument(accessToken, source.documentId)
      const existing = findDocumentWorkItemId(latest.relations, source)
      if (existing && existing !== linkedWorkItemId) {
        forgetUnlinked(key, session)
        throw new ActionItemWorkItemError('already-linked')
      }
      // The item may have been removed since the Work Item was made; the Work Item is kept for
      // the next attempt rather than linked to an item that no longer shows it.
      if (!existing && !hasDocumentWorkItemSource(latest, source)) {
        throw new ActionItemWorkItemError('item-gone')
      }
      // Edit access may have been taken away since the Work Item was made; it is kept for a link
      // once access is back.
      if (!existing && !latest.capabilities.canEdit) throw new ActionItemWorkItemError('read-only')
      // A sign-out while the Document was read ends the attempt before the link is sent.
      if (!existing && !canSendChecklistWorkItemRequest(session, accessToken)) throw new ActionItemWorkItemError('create')
      if (!existing) {
        const operations = [{
          operationId: createDocumentOperationId(),
          relation: createDocumentWorkItemRelation(source, linkedWorkItemId, new Date()),
          type: 'upsert-relation' as const,
        }]
        await mutationRunner.run(
          `action-item:link:${createDocumentWorkItemSourceKey(source)}`,
          linkedWorkItemId,
          (context) => {
            // The runner sends on a later tick, so a sign-out after the check above still stops it.
            if (!canSendChecklistWorkItemRequest(session, accessToken)) throw new ActionItemWorkItemError('create')
            return applyDocumentOperations(
              accessToken,
              source.documentId,
              { baseRevision: latest.revision, clientId, operations },
              context,
            )
          },
        )
      }
    } catch (error) {
      if (error instanceof ActionItemWorkItemError) throw error
      // The item was removed after the read; the Work Item is kept for the next attempt.
      if (error instanceof DocumentsApiError && error.code === 'DocumentRelationSourceMissing') {
        throw new ActionItemWorkItemError('item-gone')
      }
      // The Work Item was deleted before it was linked, whether the target check or the backlink
      // write found it gone. It is forgotten, so the next attempt converts the item again and
      // takes the Work Item the server holds for it now.
      if (
        error instanceof DocumentsApiError &&
        (error.code === 'InvalidDocumentRelationTarget' || error.code === 'DocumentRelationTargetDeleted')
      ) {
        forgetUnlinked(key, session)
        throw new ActionItemWorkItemError('link')
      }
      // Edit access was taken away after the read; the Work Item is kept for a link once it is back.
      if (error instanceof DocumentsApiError && error.code === 'DocumentEditDenied') {
        throw new ActionItemWorkItemError('read-only')
      }
      // The link may already be saved, by the editor sharing this create or by this request whose
      // response was lost; then it is done.
      const saved = await getDocument(accessToken, source.documentId).then(
        (latest) => findDocumentWorkItemId(latest.relations, source),
        () => undefined,
      )
      if (saved !== linkedWorkItemId) throw new ActionItemWorkItemError('link')
    }
    forgetUnlinked(key, session)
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
