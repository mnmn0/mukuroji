import {
  BULK_OPERATION_MAX_ITEMS,
  type BulkOperation,
  type BulkOperationPreview,
  type BulkOperationRequest,
} from '@mukuroji/contracts'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { MessageKey } from '../../shared/i18n/i18n'
import { BulkOperationNotSentError, BulkOperationsApiError } from '../api/errors'
import { BulkOperationResultPanel } from './BulkOperationResultPanel'
import {
  bulkEditFields,
  createBulkEditPatch,
  isBulkOperationPreviewRequestCurrent,
  type BulkEditField,
  type BulkOperationSelection,
} from '../model/bulkOperation'
import {
  resolveBulkOperationToolbarActionSelection,
  type BulkOperationTaskActionId,
  type BulkOperationToolbarAction,
} from '../model/bulkOperationActionHandshake'
import { resolveBulkOperationTaskActionUndoToken } from '../model/bulkOperationTaskAction'

export type { BulkOperationSelection } from '../model/bulkOperation'

const bulkPriorities = ['high', 'medium', 'low'] as const

/** Canonical bulk action requested by another Project action entrance. */
export type BulkOperationTaskActionRequest = {
  /** Project action to reveal in the bulk-operation toolbar. */
  actionId: BulkOperationTaskActionId
  /** Project that owned the selection when the action was requested. */
  projectId: string
  /** Monotonic identifier that permits repeated requests for the same action. */
  requestId: number
}

/** Invocation identity retained by non-operation terminal bulk outcomes. */
type BulkOperationTaskActionInterruptionIdentity = {
  /** Monotonic request accepted by the toolbar instance that produced this outcome. */
  requestId?: number
}

/** Non-operation terminal outcome returned by the bulk editor to a pending canonical action. */
export type BulkOperationTaskActionInterruption = BulkOperationTaskActionInterruptionIdentity & (
  | {
      /** User dismissed the preview or switched to the non-canonical generic editor. */
      kind: 'cancelled'
    }
  | {
      /** Preview or apply raised an unexpected mutation error. */
      kind: 'failed'
      /** Original error retained for the surface's safe failure mapper. */
      error: unknown
    }
  | {
      /** Authoritative preview rejected persistence for one or more targets. */
      kind: 'preview-rejected'
      /** Revision-bound per-target validation outcomes. */
      preview: BulkOperationPreview
    }
)

/** Move action で選択できる Project です。 */
export type BulkOperationProjectOption = {
  /** API に渡す Project ID です。 */
  id: string
  /** Select に表示する Project 名です。 */
  label: string
}

/** Describes the durable bulk mutation that is about to be dispatched. */
export type BulkOperationMutationContext = {
  /** Bulk request used for an apply or resume action. */
  request?: BulkOperationRequest
  /** Durable operation used for retry or undo. */
  operation?: BulkOperation
  /** Toolbar action that will dispatch the mutation. */
  kind: 'apply' | 'resume' | 'retry' | 'undo'
}

/** BulkOperationToolbar の props です。 */
export type BulkOperationToolbarProps = {
  /** API が request scope として検証する Workspace ID です。 */
  workspaceId: string
  /** Checkbox 選択済み item です。 */
  selectedItems: BulkOperationSelection[]
  /** 現在の filter で表示中の item です。 */
  visibleItems: BulkOperationSelection[]
  /** Move action の Project 候補です。 */
  projectOptions?: BulkOperationProjectOption[]
  /** 権限不足で mutation を禁止するかどうかです。 */
  readOnly?: boolean
  /** Canonical action requested by command-menu or another shared entrance. */
  taskActionRequest?: BulkOperationTaskActionRequest
  /** 現在 locale の翻訳関数です。 */
  t: (key: MessageKey) => string
  /** 表示中 item の checkbox state をまとめて変更します。 */
  onVisibleSelectionChange: (selectionKeys: string[], selected: boolean) => void
  /** Request の validation preview を取得します。 */
  onPreview?: (request: BulkOperationRequest) => Promise<BulkOperationPreview>
  /** Preview token で operation を確定します。 */
  onApply?: (
    request: BulkOperationRequest,
    preview: BulkOperationPreview,
    resumedOperation?: BulkOperation,
  ) => Promise<BulkOperation>
  /** Failed item だけを再試行します。 */
  onRetry?: (operationId: string, operation?: BulkOperation) => Promise<BulkOperation>
  /** 成功 item を undo します。 */
  onUndo?: (operationId: string, operation?: BulkOperation) => Promise<BulkOperation>
  /** Checks the exact target before apply, retry, resume, or undo dispatch. */
  onBeforeMutation?: (context: BulkOperationMutationContext) => boolean
  /**
   * Keeps the preview of an apply whose answer never arrived, whatever is selected now, so the same
   * request can be sent again and the server returns the operation it stored. While it is kept, no
   * new preview replaces it and leaving the page asks first. Off by default: a failed apply is then
   * offered only while the selection still matches it.
   */
  keepUnconfirmedApply?: boolean
  /**
   * Reports whether a kept request is on its way or an apply whose answer never arrived is kept,
   * so the page can guard leaving it.
   */
  onUnconfirmedApplyChange?: (unconfirmed: boolean) => void
  /**
   * Asks before closing drops an apply whose answer never arrived; defaults to a browser dialog.
   *
   * @returns Whether to close anyway.
   */
  confirmDiscardUnconfirmedApply?: () => boolean
  /** Operation 更新後に selection と親 cache を同期します。 */
  onOperationComplete?: (operation: BulkOperation) => void
  /** Returns an applied operation to the exact canonical request that opened this toolbar. */
  onTaskActionOperationComplete?: (
    request: BulkOperationTaskActionRequest,
    operation: BulkOperation,
  ) => void
  /** Claims the exact canonical request immediately before apply dispatch. */
  onTaskActionMutationStart?: (request: BulkOperationTaskActionRequest) => boolean
  /** Runs a toolbar action entrance through the shared Project action registry. */
  onTaskActionRequest?: (
    actionId: BulkOperationTaskActionRequest['actionId'],
  ) => Promise<boolean>
  /** Acknowledges that the current canonical entrance initialized this toolbar instance. */
  onTaskActionRequestConsumed?: (requestId: number) => void
  /** Returns cancellation, preview rejection, or mutation failure to the pending action bridge. */
  onTaskActionInterrupted?: (interruption: BulkOperationTaskActionInterruption) => void
  /** Story/test で表示する初期 preview です。 */
  initialPreview?: BulkOperationPreview
  /** Story/test で表示する初期 operation です。 */
  initialOperation?: BulkOperation
}

/**
 * 選択中 Work Item の edit/move/archive を preview してから確定する toolbar です。
 */
export function BulkOperationToolbar({
  workspaceId,
  selectedItems,
  visibleItems,
  projectOptions = [],
  readOnly = false,
  taskActionRequest,
  t,
  onVisibleSelectionChange,
  onPreview,
  onApply,
  onRetry,
  onUndo,
  onBeforeMutation,
  keepUnconfirmedApply = false,
  onUnconfirmedApplyChange,
  confirmDiscardUnconfirmedApply,
  onOperationComplete,
  onTaskActionOperationComplete,
  onTaskActionMutationStart,
  onTaskActionRequest,
  onTaskActionRequestConsumed,
  onTaskActionInterrupted,
  initialPreview,
  initialOperation,
}: BulkOperationToolbarProps) {
  const fieldId = useId()
  const valueId = useId()
  const targetProjectId = useId()
  const selectAllRef = useRef<HTMLInputElement>(null)
  const [chosenAction, setAction] = useState<BulkOperationToolbarAction>(
    taskActionRequest?.actionId ?? 'edit',
  )
  const [chosenEditField, setEditField] = useState<BulkEditField>(
    taskActionRequest?.actionId === 'assign' ? 'assigneeUserId' : 'workflowStatusId',
  )
  const [editValue, setEditValue] = useState('')
  const [moveProjectId, setMoveProjectId] = useState('')
  const [previewedRequest, setPreviewedRequest] = useState<BulkOperationRequest>()
  const [preview, setPreview] = useState<BulkOperationPreview | undefined>(initialPreview)
  const [operation, setOperation] = useState<BulkOperation | undefined>(initialOperation)
  const [activeTaskActionRequest, setActiveTaskActionRequest] = useState(taskActionRequest)
  const [errorMessage, setErrorMessage] = useState<string>()
  // An apply whose answer never arrived may have been saved. Where the surface keeps it, its preview
  // stays offered whatever is selected now, so the same request can be sent again and the server
  // can return the stored operation instead of the selection having to rebuild it.
  const [unconfirmedApply, setUnconfirmedApply] = useState(false)
  const unconfirmedNoteId = useId()
  const [busyState, setBusyState] = useState<
    'preview' | 'apply' | 'resume' | 'retry' | 'undo'
  >()
  const selectedKeySet = useMemo(
    () => new Set(selectedItems.map((item) => item.selectionKey)),
    [selectedItems],
  )
  const allVisibleSelected = visibleItems.length > 0 &&
    visibleItems.every((item) => selectedKeySet.has(item.selectionKey))
  const someVisibleSelected = visibleItems.some((item) => selectedKeySet.has(item.selectionKey))

  // Leaving the page would drop the only copy of a request that is on its way or whose answer never
  // arrived, so the browser and the page ask first while one is kept. An apply, a resume, a retry,
  // or an undo may each change Work Items on the server before its answer comes back.
  const sendingKept = keepUnconfirmedApply && busyState !== undefined && busyState !== 'preview'
  const guardingApply = unconfirmedApply || sendingKept
  /**
   * Keeps or drops the unconfirmed apply and tells the owning page whether to keep guarding it.
   *
   * @param next - Whether an apply whose answer never arrived is still kept.
   */
  const markUnconfirmedApply = useCallback((next: boolean) => {
    setUnconfirmedApply(next)
    onUnconfirmedApplyChange?.(next)
  }, [onUnconfirmedApplyChange])
  /** Tells the owning page that a kept request is on its way, before its answer can arrive. */
  const markKeptSending = () => {
    if (keepUnconfirmedApply) onUnconfirmedApplyChange?.(true)
  }
  /**
   * Tells the owning page, once a kept retry or undo has settled, that only an unconfirmed apply
   * still needs guarding; these requests leave the unconfirmed apply as it was.
   */
  const markKeptSettled = () => {
    if (keepUnconfirmedApply) onUnconfirmedApplyChange?.(unconfirmedApply)
  }
  useEffect(() => {
    if (!guardingApply) return undefined
    /** Asks the browser to confirm leaving the page. */
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [guardingApply])

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someVisibleSelected && !allVisibleSelected
    }
  }, [allVisibleSelected, someVisibleSelected])

  // Moving is not offered without a Project to move to, so when the options run out, such as after
  // the plan switches to the user's own lines, the toolbar falls back to editing.
  const action: BulkOperationToolbarAction = chosenAction === 'move' && projectOptions.length === 0 ? 'edit' : chosenAction
  const editField: BulkEditField = action === 'edit' && chosenEditField === 'assigneeUserId' ? 'workflowStatusId' : chosenEditField
  // A target picked from options that are no longer offered, such as another Team's Project,
  // is not sent.
  const offeredMoveProjectId = projectOptions.some((project) => project.id === moveProjectId) ? moveProjectId : ''
  const request = createBulkOperationRequest(
    workspaceId,
    action,
    selectedItems,
    editField,
    editValue,
    offeredMoveProjectId,
  )
  const isPreviewRequestCurrent = !previewedRequest ||
    isBulkOperationPreviewRequestCurrent(previewedRequest, request)
  const activePreview = isPreviewRequestCurrent || unconfirmedApply ? preview : undefined
  const requestReady = request !== undefined
  const mutationsAvailable = !readOnly && Boolean(onPreview && onApply)

  const resetReview = useCallback(() => {
    setPreview(undefined)
    setPreviewedRequest(undefined)
    setOperation(undefined)
    setErrorMessage(undefined)
    markUnconfirmedApply(false)
  }, [markUnconfirmedApply])

  /** Dismisses preview state and cancels an accepted action that has not applied. */
  const closeReview = useCallback(() => {
    // Closing drops the only copy of an apply that may have been saved, so it is asked first.
    if (unconfirmedApply) {
      const discard = confirmDiscardUnconfirmedApply ?? (() => window.confirm(t('bulk.unconfirmedApply.discard')))
      if (!discard()) return
    }
    onTaskActionInterrupted?.({
      kind: 'cancelled',
      ...(activeTaskActionRequest
        ? { requestId: activeTaskActionRequest.requestId }
        : {}),
    })
    setActiveTaskActionRequest(undefined)
    resetReview()
  }, [activeTaskActionRequest, confirmDiscardUnconfirmedApply, onTaskActionInterrupted, resetReview, t, unconfirmedApply])

  /** Activates one toolbar mode after its canonical entrance has been accepted. */
  const activateAction = useCallback((nextAction: BulkOperationToolbarAction) => {
    setAction(nextAction)
    if (nextAction === 'assign') setEditField('assigneeUserId')
    if (nextAction === 'edit') setEditField('workflowStatusId')
    resetReview()
  }, [resetReview])

  useEffect(() => {
    if (!taskActionRequest) return
    queueMicrotask(() => {
      activateAction(taskActionRequest.actionId)
      setActiveTaskActionRequest(taskActionRequest)
    })
    onTaskActionRequestConsumed?.(taskActionRequest.requestId)
  }, [activateAction, onTaskActionRequestConsumed, taskActionRequest])

  /** Routes parameterized Project actions through the shared registry before revealing inputs. */
  const selectAction = (nextAction: BulkOperationToolbarAction) => {
    const selection = resolveBulkOperationToolbarActionSelection(
      nextAction,
      onTaskActionRequest !== undefined,
    )
    if (selection.immediateAction) {
      onTaskActionInterrupted?.({
        kind: 'cancelled',
        ...(activeTaskActionRequest
          ? { requestId: activeTaskActionRequest.requestId }
          : {}),
      })
      setActiveTaskActionRequest(undefined)
      activateAction(selection.immediateAction)
      return
    }
    if (!selection.requestedActionId || !onTaskActionRequest) return

    setErrorMessage(undefined)
    void onTaskActionRequest(selection.requestedActionId).catch((error: unknown) => {
      setErrorMessage(toBulkErrorMessage(error, t))
    })
  }

  const handlePreview = async () => {
    if (busyState !== undefined || !request || !requestReady || !onPreview) {
      return
    }

    setBusyState('preview')
    setErrorMessage(undefined)
    try {
      const nextPreview = await onPreview(request)
      setPreviewedRequest(request)
      setPreview(nextPreview)
      setOperation(undefined)
      markUnconfirmedApply(false)
      if (!nextPreview.canApply && activeTaskActionRequest) {
        onTaskActionInterrupted?.({
          kind: 'preview-rejected',
          preview: nextPreview,
          requestId: activeTaskActionRequest.requestId,
        })
        setActiveTaskActionRequest(undefined)
        resetReview()
      }
    } catch (error) {
      setErrorMessage(toBulkErrorMessage(error, t))
      if (activeTaskActionRequest) {
        onTaskActionInterrupted?.({
          error,
          kind: 'failed',
          requestId: activeTaskActionRequest.requestId,
        })
        setActiveTaskActionRequest(undefined)
        resetReview()
      }
    } finally {
      setBusyState(undefined)
    }
  }

  /** Applies the preview after the owning surface approves the exact targets. */
  const handleApply = async () => {
    if (busyState !== undefined || !previewedRequest || !activePreview || !onApply) {
      return
    }
    if (onBeforeMutation && !onBeforeMutation({ kind: 'apply', request: previewedRequest })) return
    if (
      activeTaskActionRequest &&
      onTaskActionMutationStart &&
      !onTaskActionMutationStart(activeTaskActionRequest)
    ) {
      setActiveTaskActionRequest(undefined)
      resetReview()
      return
    }

    setBusyState('apply')
    markKeptSending()
    setErrorMessage(undefined)
    try {
      const nextOperation = await onApply(previewedRequest, activePreview)
      setOperation(nextOperation)
      // A running answer may come from a concurrent send of the same request that has not settled
      // yet; if that send stops, only sending this request again lets the server settle it.
      markUnconfirmedApply(keepUnconfirmedApply && nextOperation.status === 'running')
      if (activeTaskActionRequest) {
        onTaskActionOperationComplete?.(activeTaskActionRequest, nextOperation)
        setActiveTaskActionRequest(undefined)
      }
      onOperationComplete?.(nextOperation)
    } catch (error) {
      setErrorMessage(toBulkErrorMessage(error, t))
      // A request refused before it was sent has no answer to wait for, so an earlier unconfirmed
      // apply stays as it was. A first send the server refused was not saved. A re-send stays
      // unconfirmed even when refused, as the server checks the session and permissions before it
      // looks for a saved operation, so the first send may still have been saved. Any other
      // failure may have been saved without its answer.
      markUnconfirmedApply(error instanceof BulkOperationNotSentError
        ? unconfirmedApply
        : keepUnconfirmedApply && (unconfirmedApply || !isAnsweredRefusal(error)))
      if (activeTaskActionRequest) {
        onTaskActionInterrupted?.({
          error,
          kind: 'failed',
          requestId: activeTaskActionRequest.requestId,
        })
        setActiveTaskActionRequest(undefined)
        resetReview()
      }
    } finally {
      setBusyState(undefined)
    }
  }

  /** Retries only the durable operation items approved by the owning surface. */
  const handleRetry = async () => {
    if (busyState !== undefined || !operation || !onRetry) {
      return
    }

    if (onBeforeMutation && !onBeforeMutation({ kind: 'retry', operation })) return

    setBusyState('retry')
    markKeptSending()
    setErrorMessage(undefined)
    try {
      const nextOperation = await onRetry(operation.id, operation)
      setOperation(nextOperation)
      onOperationComplete?.(nextOperation)
    } catch (error) {
      setErrorMessage(toBulkErrorMessage(error, t))
    } finally {
      setBusyState(undefined)
      markKeptSettled()
    }
  }

  /** Resumes the current durable operation after the owning surface approves it. */
  const handleResume = async () => {
    if (busyState !== undefined || !operation || !previewedRequest || !preview || !onApply) {
      return
    }

    if (onBeforeMutation && !onBeforeMutation({ kind: 'resume', operation, request: previewedRequest })) return

    setBusyState('resume')
    markKeptSending()
    setErrorMessage(undefined)
    try {
      const nextOperation = await onApply(previewedRequest, preview, operation)
      setOperation(nextOperation)
      if (keepUnconfirmedApply) markUnconfirmedApply(nextOperation.status === 'running')
      onOperationComplete?.(nextOperation)
    } catch (error) {
      setErrorMessage(toBulkErrorMessage(error, t))
      // A resume that failed leaves the unconfirmed apply as it was.
      markKeptSettled()
    } finally {
      setBusyState(undefined)
    }
  }

  /** Undoes the current durable operation after the owning surface approves it. */
  const handleUndo = async () => {
    if (busyState !== undefined || !operation || !onUndo) {
      return
    }
    const undoToken = resolveBulkOperationTaskActionUndoToken(operation)
    if (!undoToken) return

    if (onBeforeMutation && !onBeforeMutation({ kind: 'undo', operation })) return

    setBusyState('undo')
    markKeptSending()
    setErrorMessage(undefined)
    try {
      const nextOperation = await onUndo(undoToken, operation)
      setOperation(nextOperation)
      onOperationComplete?.(nextOperation)
    } catch (error) {
      setErrorMessage(toBulkErrorMessage(error, t))
    } finally {
      setBusyState(undefined)
      markKeptSettled()
    }
  }

  return (
    <section className="workbench-toolbar mt-3 px-3 py-3" data-testid="bulk-operation-toolbar">
      <div className="flex flex-wrap items-center gap-2">
        <label className="inline-flex min-h-9 items-center gap-2 rounded-md border border-[var(--workbench-border)] bg-surface px-3 text-sm font-semibold text-[var(--workbench-text)]">
          <input
            aria-label={t('bulk.selectVisible')}
            checked={allVisibleSelected}
            className="h-4 w-4 rounded border-[var(--workbench-border-strong)] text-[var(--workbench-primary-text)]"
            disabled={readOnly || visibleItems.length === 0 || busyState !== undefined}
            onChange={(event) => onVisibleSelectionChange(
              visibleItems.map((item) => item.selectionKey),
              event.target.checked,
            )}
            ref={selectAllRef}
            type="checkbox"
          />
          {t('bulk.selectVisible')}
        </label>
        <span className="workbench-badge-primary" data-testid="bulk-selected-count">
          {t('bulk.selectedCount').replace('{count}', String(selectedItems.length))}
        </span>
        {selectedItems.length > BULK_OPERATION_MAX_ITEMS ? (
          <p className="basis-full text-sm font-semibold text-fg-amber-800" data-testid="bulk-too-many" role="status">
            {t('bulk.tooManySelected').replaceAll('{max}', String(BULK_OPERATION_MAX_ITEMS))}
          </p>
        ) : null}
        {/* Moving needs a Project to move to, so it is not offered when there is none. */}
        {(['edit', 'move', 'assign', 'archive'] as const).filter((candidate) => candidate !== 'move' || projectOptions.length > 0).map((candidate) => (
          <button
            aria-pressed={action === candidate}
            className={`min-h-9 max-[720px]:min-h-11 rounded-md border px-3 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-50 ${selectedItems.length === 0 ? 'max-[760px]:hidden' : ''} ${
              action === candidate
                ? 'border-[var(--workbench-primary)] bg-tone-e5f7f4 text-[var(--workbench-primary-text)]'
                : 'border-[var(--workbench-border)] bg-surface text-[var(--workbench-text)] hover:border-[var(--workbench-primary)]'
            }`}
            disabled={
              !mutationsAvailable || selectedItems.length === 0 || busyState !== undefined || unconfirmedApply
            }
            key={candidate}
            onClick={() => void selectAction(candidate)}
            type="button"
          >
            {resolveBulkOperationActionLabel(candidate, t)}
          </button>
        ))}
      </div>

      {readOnly ? (
        <p className="mt-2 text-sm font-semibold text-[var(--workbench-muted)]">
          {t('bulk.readOnly')}
        </p>
      ) : selectedItems.length === 0 ? (
        <p className="mt-2 text-sm font-medium text-[var(--workbench-muted)] max-[760px]:hidden">{t('bulk.noSelection')}</p>
      ) : (
        // While a request is being sent, or an apply's answer is unknown, the request is the only
        // copy, so the controls that would replace it stay disabled until it settles, is sent again,
        // or is closed.
        <fieldset
          className="mt-3 flex min-w-0 flex-wrap items-end gap-3 border-t border-[var(--workbench-border)] pt-3"
          disabled={unconfirmedApply || busyState !== undefined}
        >
          {action === 'edit' ? (
            <>
              <label className="grid min-w-48 gap-1 text-xs font-semibold text-[var(--workbench-muted)]" htmlFor={fieldId}>
                {t('bulk.edit.field')}
                <select
                  className="workbench-input h-9 bg-surface px-3 text-sm"
                  id={fieldId}
                  onChange={(event) => {
                    setEditField(event.target.value as BulkEditField)
                    setEditValue('')
                    resetReview()
                  }}
                  value={editField}
                >
                  {bulkEditFields.filter((field) => field !== 'assigneeUserId').map((field) => (
                    <option key={field} value={field}>{t(`bulk.edit.field.${field}`)}</option>
                  ))}
                </select>
              </label>
              <label className="grid min-w-56 flex-1 gap-1 text-xs font-semibold text-[var(--workbench-muted)]" htmlFor={valueId}>
                {t('bulk.edit.value')}
                {editField === 'priority' ? (
                  <select
                    className="workbench-input h-9 bg-surface px-3 text-sm"
                    id={valueId}
                    onChange={(event) => {
                      setEditValue(event.target.value)
                      resetReview()
                    }}
                    value={editValue}
                  >
                    <option value="">{t('bulk.edit.valuePlaceholder')}</option>
                    {bulkPriorities.map((priority) => (
                      <option key={priority} value={priority}>{t(`tasks.priority.${priority}`)}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="workbench-input h-9 px-3 text-sm"
                    id={valueId}
                    onChange={(event) => {
                      setEditValue(event.target.value)
                      resetReview()
                    }}
                    placeholder={t(`bulk.edit.placeholder.${editField}`)}
                    type="text"
                    value={editValue}
                  />
                )}
              </label>
            </>
          ) : null}
          {action === 'assign' ? (
            <label className="grid min-w-56 flex-1 gap-1 text-xs font-semibold text-[var(--workbench-muted)]" htmlFor={valueId}>
              {t('bulk.edit.field.assigneeUserId')}
              <input
                className="workbench-input h-9 px-3 text-sm"
                id={valueId}
                onChange={(event) => {
                  setEditValue(event.target.value)
                  resetReview()
                }}
                placeholder={t('bulk.edit.placeholder.assigneeUserId')}
                type="text"
                value={editValue}
              />
            </label>
          ) : null}
          {action === 'move' ? (
            <label className="grid min-w-64 flex-1 gap-1 text-xs font-semibold text-[var(--workbench-muted)]" htmlFor={targetProjectId}>
              {t('bulk.move.targetProject')}
              <select
                className="workbench-input h-9 bg-surface px-3 text-sm"
                id={targetProjectId}
                onChange={(event) => {
                  setMoveProjectId(event.target.value)
                  resetReview()
                }}
                value={offeredMoveProjectId}
              >
                <option value="">{t('bulk.move.targetPlaceholder')}</option>
                {projectOptions.map((project) => (
                  <option key={project.id} value={project.id}>{project.label}</option>
                ))}
              </select>
            </label>
          ) : null}
          {action === 'archive' ? (
            <p className="min-w-64 flex-1 text-sm font-semibold text-fg-amber-800">
              {t('bulk.archive.description')}
            </p>
          ) : null}
          <button
            className="workbench-button-primary h-9 px-4 text-sm disabled:cursor-not-allowed disabled:opacity-50"
            aria-describedby={unconfirmedApply ? unconfirmedNoteId : undefined}
            disabled={!requestReady || busyState !== undefined || unconfirmedApply}
            onClick={() => void handlePreview()}
            type="button"
          >
            {t(busyState === 'preview' ? 'bulk.previewing' : 'bulk.preview')}
          </button>
        </fieldset>
      )}

      {unconfirmedApply ? (
        <p className="text-sm font-semibold text-fg-amber-800" data-testid="bulk-unconfirmed-apply" id={unconfirmedNoteId}>
          {t(operation?.status === 'running' ? 'bulk.unconfirmedRunning' : 'bulk.unconfirmedApply')}
        </p>
      ) : null}

      {activePreview || operation || errorMessage ? (
        <BulkOperationResultPanel
          errorMessage={errorMessage}
          isApplying={busyState === 'apply'}
          isResuming={busyState === 'resume'}
          isRetrying={busyState === 'retry'}
          isUndoing={busyState === 'undo'}
          operation={operation}
          preview={activePreview}
          t={t}
          onApply={activePreview && onApply ? () => void handleApply() : undefined}
          // While a kept request is on its way, closing would drop the result it may bring back and
          // the request it may need to send again.
          closeDisabled={sendingKept}
          // A read-only toolbar keeps its result to show, but sends nothing from it. One request is
          // sent at a time, so a preview's answer cannot settle or replace an apply still on its way.
          actionsDisabled={readOnly || busyState !== undefined}
          onClose={closeReview}
          onResume={operation && previewedRequest && preview && onApply
            ? () => void handleResume()
            : undefined}
          onConfirmRunning={keepUnconfirmedApply && operation && previewedRequest && preview && onApply
            ? () => void handleResume()
            : undefined}
          onRetry={operation && onRetry ? () => void handleRetry() : undefined}
          onUndo={operation && onUndo ? () => void handleUndo() : undefined}
        />
      ) : null}
    </section>
  )
}

function createBulkOperationRequest(
  workspaceId: string,
  action: BulkOperationToolbarAction,
  selectedItems: BulkOperationSelection[],
  editField: BulkEditField,
  editValue: string,
  moveProjectId: string,
): BulkOperationRequest | undefined {
  // The server takes at most this many Work Items in one change, so a larger selection is not sent.
  if (selectedItems.length === 0 || selectedItems.length > BULK_OPERATION_MAX_ITEMS) {
    return undefined
  }

  const items = selectedItems.map(({ teamId, workItemId, expectedRevision }) => ({
    expectedRevision,
    teamId,
    workItemId,
  }))

  if (action === 'archive') {
    return { action: { archived: true, type: action }, items, workspaceId }
  }

  if (action === 'move') {
    const normalizedProjectId = moveProjectId.trim()
    if (!normalizedProjectId) {
      return undefined
    }
    return {
      action: { targetProjectId: normalizedProjectId, type: action },
      items,
      workspaceId,
    }
  }

  if (action === 'assign') {
    if (!editValue.trim()) return undefined
    return {
      action: {
        patch: createBulkEditPatch('assigneeUserId', editValue),
        type: 'edit',
      },
      items,
      workspaceId,
    }
  }

  if (!editValue.trim()) {
    return undefined
  }

  return {
    action: {
      patch: createBulkEditPatch(editField, editValue),
      type: 'edit',
    },
    items,
    workspaceId,
  }
}

/** Resolves one localized toolbar action label without widening message keys. */
function resolveBulkOperationActionLabel(
  action: BulkOperationToolbarAction,
  t: (key: MessageKey) => string,
): string {
  if (action === 'assign') return t('taskViews.action.assign')
  if (action === 'edit') return t('bulk.action.edit')
  if (action === 'move') return t('bulk.action.move')
  return t('bulk.action.archive')
}

/**
 * Tells whether the server answered a request with a refusal, such as a stale revision, so that
 * the request was not saved; a server failure or a lost connection is not one.
 *
 * @param error - Error the request failed with.
 * @returns Whether the server refused the request.
 */
function isAnsweredRefusal(error: unknown): boolean {
  // A revision conflict can come after the operation was created, when another send of the same
  // apply resumed it, so it does not show that nothing was saved.
  return error instanceof BulkOperationsApiError && error.status >= 400 && error.status < 500 &&
    error.code !== 'BulkOperationRevisionConflict'
}

function toBulkErrorMessage(error: unknown, t: (key: MessageKey) => string) {
  return error instanceof Error && error.message ? error.message : t('bulk.error')
}
