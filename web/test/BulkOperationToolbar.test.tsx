import { describe, expect, test } from 'bun:test'
import { AUTOMATION_SCHEMA_VERSION, BULK_OPERATION_MAX_ITEMS, type BulkOperation, type BulkOperationRequest } from '@mukuroji/contracts'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  BulkOperationToolbar,
  type BulkOperationSelection,
} from '../src/bulk-operations/ui/BulkOperationToolbar'
import { resolveBulkOperationToolbarActionSelection } from '../src/bulk-operations/model/bulkOperationActionHandshake'
import { BulkOperationResultPanel } from '../src/bulk-operations/ui/BulkOperationResultPanel'
import {
  clearSucceededBulkSelection,
  createBulkEditPatch,
  getResumableBulkOperationItems,
  getRetryableBulkOperationItems,
  isBulkOperationPreviewRequestCurrent,
  updateBulkItemSelection,
  updateVisibleBulkSelection,
} from '../src/bulk-operations/model/bulkOperation'
import { createTranslator } from '../src/shared/i18n/i18n'

const selections: BulkOperationSelection[] = [
  {
    expectedRevision: 1,
    label: 'Core item',
    selectionKey: 'refero:core-team:same-id',
    teamId: 'core-team',
    workItemId: 'same-id',
  },
  {
    expectedRevision: 4,
    label: 'Design item',
    selectionKey: 'refero:design-team:same-id',
    teamId: 'design-team',
    workItemId: 'same-id',
  },
  {
    expectedRevision: 2,
    label: 'Retry item',
    selectionKey: 'refero:core-team:retry-me',
    teamId: 'core-team',
    workItemId: 'retry-me',
  },
]

const partialOperation = {
  action: { archived: true, type: 'archive' as const },
  actorMemberKey: 'member-owner',
  createdAt: '2026-07-16T00:00:00.000Z',
  id: 'bulk-1',
  revision: 4,
  items: [
    {
      expectedRevision: 1,
      retryable: false,
      status: 'succeeded' as const,
      teamId: 'core-team',
      undoable: true,
      workItemId: 'same-id',
    },
    {
      errorCode: 'WorkItemRevisionConflict',
      errorMessage: 'Revision changed.',
      expectedRevision: 4,
      retryable: false,
      status: 'failed' as const,
      teamId: 'design-team',
      undoable: false,
      workItemId: 'same-id',
    },
    {
      errorCode: 'TransientFailure',
      errorMessage: 'Retry this item.',
      expectedRevision: 2,
      retryable: true,
      status: 'failed' as const,
      teamId: 'core-team',
      undoable: false,
      workItemId: 'retry-me',
    },
  ],
  schemaVersion: AUTOMATION_SCHEMA_VERSION,
  status: 'partial' as const,
  updatedAt: '2026-07-16T00:00:01.000Z',
  workspaceId: 'workspace-1',
}

const runningOperation = {
  ...partialOperation,
  items: [
    ...partialOperation.items,
    {
      expectedRevision: 3,
      retryable: false,
      status: 'ready' as const,
      teamId: 'core-team',
      undoable: false,
      workItemId: 'not-started',
    },
  ],
  status: 'running' as const,
}

describe('BulkOperationToolbar', () => {
  test('builds a normalized scalar Work Item patch', () => {
    expect(createBulkEditPatch('workflowStatusId', ' active ')).toEqual({
      workflowStatusId: 'active',
    })
  })

  test('rejects non-canonical bulk edit values', () => {
    expect(() => createBulkEditPatch('priority', 'urgent')).toThrow(RangeError)
  })

  test('selects only visible rows while preserving hidden selections', () => {
    expect(updateVisibleBulkSelection(
      ['hidden'],
      ['visible-1', 'visible-2'],
      true,
    )).toEqual(['hidden', 'visible-1', 'visible-2'])
    expect(updateVisibleBulkSelection(
      ['hidden', 'visible-1', 'visible-2'],
      ['visible-1', 'visible-2'],
      false,
    )).toEqual(['hidden'])
  })

  test('keeps the selection-time revision snapshot until an item is reselected', () => {
    const selectedSnapshot = selections[0]
    const refreshedItem = { ...selectedSnapshot, expectedRevision: 2 }

    expect(updateBulkItemSelection(
      [selectedSnapshot],
      [refreshedItem],
      [selectedSnapshot.selectionKey],
      true,
    )).toEqual([selectedSnapshot])
    expect(updateBulkItemSelection(
      [],
      [refreshedItem],
      [selectedSnapshot.selectionKey],
      true,
    )).toEqual([refreshedItem])
  })

  test('invalidates a pending preview when any normalized request input changes', () => {
    const previewedEditRequest: BulkOperationRequest = {
      action: {
        patch: { workflowStatusId: 'active' },
        type: 'edit',
      },
      items: selections.map(({ expectedRevision, teamId, workItemId }) => ({
        expectedRevision,
        teamId,
        workItemId,
      })),
      workspaceId: 'workspace-1',
    }
    const previewedMoveRequest: BulkOperationRequest = {
      ...previewedEditRequest,
      action: { targetProjectId: 'project-1', type: 'move' },
    }

    expect(isBulkOperationPreviewRequestCurrent(
      previewedEditRequest,
      { ...previewedEditRequest, items: [...previewedEditRequest.items].reverse() },
    )).toBe(true)
    expect(isBulkOperationPreviewRequestCurrent(
      previewedEditRequest,
      { ...previewedEditRequest, action: { archived: true, type: 'archive' } },
    )).toBe(false)
    expect(isBulkOperationPreviewRequestCurrent(
      previewedEditRequest,
      {
        ...previewedEditRequest,
        action: { patch: { workflowStatusId: 'in-review' }, type: 'edit' },
      },
    )).toBe(false)
    expect(isBulkOperationPreviewRequestCurrent(
      previewedMoveRequest,
      { ...previewedMoveRequest, action: { targetProjectId: 'project-2', type: 'move' } },
    )).toBe(false)
    expect(isBulkOperationPreviewRequestCurrent(
      previewedEditRequest,
      { ...previewedEditRequest, workspaceId: 'workspace-2' },
    )).toBe(false)
    expect(isBulkOperationPreviewRequestCurrent(
      previewedEditRequest,
      {
        ...previewedEditRequest,
        items: previewedEditRequest.items.map((item, index) =>
          index === 0 ? { ...item, expectedRevision: item.expectedRevision + 1 } : item
        ),
      },
    )).toBe(false)
  })

  test('matches reordered requests using locale-independent item and object-key ordering', () => {
    const composed = '\u00e9'
    const decomposed = 'e\u0301'
    const itemOrderingRequest: BulkOperationRequest = {
      action: { archived: true, type: 'archive' },
      items: [
        { expectedRevision: 1, teamId: composed, workItemId: decomposed },
        { expectedRevision: 1, teamId: decomposed, workItemId: composed },
        { expectedRevision: 2, teamId: 'same-team', workItemId: 'same-item' },
        { expectedRevision: 1, teamId: 'same-team', workItemId: 'same-item' },
      ],
      workspaceId: 'workspace-1',
    }
    const objectKeyOrderingRequest: BulkOperationRequest = {
      action: {
        patch: {
          [composed]: 'composed',
          [decomposed]: 'decomposed',
        },
        type: 'edit',
      },
      items: [
        { expectedRevision: 1, teamId: 'team-1', workItemId: 'item-1' },
      ],
      workspaceId: 'workspace-1',
    }
    const reorderedObjectKeysRequest: BulkOperationRequest = {
      ...objectKeyOrderingRequest,
      action: {
        patch: {
          [decomposed]: 'decomposed',
          [composed]: 'composed',
        },
        type: 'edit',
      },
    }

    expect(composed.normalize()).toBe(decomposed.normalize())
    expect(isBulkOperationPreviewRequestCurrent(
      itemOrderingRequest,
      { ...itemOrderingRequest, items: [...itemOrderingRequest.items].reverse() },
    )).toBe(true)
    expect(isBulkOperationPreviewRequestCurrent(
      objectKeyOrderingRequest,
      reorderedObjectKeysRequest,
    )).toBe(true)
  })

  test('clears only succeeded item selections across duplicate IDs in different Teams', () => {
    expect(clearSucceededBulkSelection(
      selections.map((item) => item.selectionKey),
      selections,
      partialOperation,
    )).toEqual([
      'refero:design-team:same-id',
      'refero:core-team:retry-me',
    ])
  })

  test('offers retry only for retryable failed items and labels conflicts separately', () => {
    const t = createTranslator('en')
    const html = renderToStaticMarkup(
      <BulkOperationResultPanel
        operation={partialOperation}
        t={t}
        onClose={() => undefined}
        onRetry={() => undefined}
        onUndo={() => undefined}
      />,
    )

    expect(getRetryableBulkOperationItems(partialOperation).map((item) => item.workItemId))
      .toEqual(['retry-me'])
    expect(html).toContain('Retry 1 failed')
    expect(html).toContain('Conflict')
    expect(html).toContain('Retry this item.')
    expect(html).toContain('Undo succeeded items')
  })

  test('offers one apply-resume action for ready and retryable items while running', () => {
    const t = createTranslator('en')
    const html = renderToStaticMarkup(
      <BulkOperationResultPanel
        operation={runningOperation}
        t={t}
        onClose={() => undefined}
        onResume={() => undefined}
        onRetry={() => undefined}
        onUndo={() => undefined}
      />,
    )

    expect(getResumableBulkOperationItems(runningOperation).map((item) => item.workItemId))
      .toEqual(['retry-me', 'not-started'])
    expect(html).toContain('Resume 2 unfinished')
    expect(html).not.toContain('Retry 1 failed')
    expect(html).not.toContain('Undo succeeded items')
  })

  test('offers a settling re-send only for a running operation with nothing left to resume', () => {
    const t = createTranslator('en')
    const settledItems = partialOperation.items.map((item) => ({
      ...item,
      errorCode: undefined,
      errorMessage: undefined,
      retryable: false,
      status: 'succeeded' as const,
      undoable: true,
    }))
    const finishing = { ...partialOperation, items: settledItems, status: 'running' as const }
    const render = (operation: BulkOperation, offered: boolean) =>
      renderToStaticMarkup(
        <BulkOperationResultPanel
          operation={operation}
          t={t}
          onClose={() => undefined}
          onConfirmRunning={offered ? () => undefined : undefined}
          onResume={() => undefined}
          onUndo={() => undefined}
        />,
      )

    expect(render(finishing, true)).toContain('Check the result again')
    expect(render(finishing, true)).not.toContain('Undo succeeded items')
    expect(render(finishing, false)).not.toContain('Check the result again')
    expect(render(runningOperation, true)).not.toContain('Check the result again')
    expect(render({ ...finishing, status: 'succeeded' }, true))
      .not.toContain('Check the result again')
  })

  test('does not offer undo when only a failed item is marked undoable', () => {
    const mismatchedUndoOperation = {
      ...partialOperation,
      items: partialOperation.items.map((item) => ({
        ...item,
        undoable: item.status === 'failed',
      })),
    }
    const html = renderToStaticMarkup(
      <BulkOperationResultPanel
        operation={mismatchedUndoOperation}
        t={createTranslator('en')}
        onClose={() => undefined}
        onUndo={() => undefined}
      />,
    )

    expect(mismatchedUndoOperation.items.some((item) => item.status === 'succeeded')).toBe(true)
    expect(mismatchedUndoOperation.items.some((item) => item.undoable)).toBe(true)
    expect(html).not.toContain('Undo succeeded items')
  })

  test('exposes assign beside move and archive as a canonical bulk entrance', () => {
    const html = renderToStaticMarkup(
      <BulkOperationToolbar
        projectOptions={[{ id: 'project-2', label: 'Project 2' }]}
        selectedItems={selections.slice(0, 2)}
        t={createTranslator('en')}
        visibleItems={selections}
        workspaceId="workspace-1"
        onApply={async () => partialOperation}
        onPreview={async () => ({
          action: { archived: true, type: 'archive' },
          canApply: true,
          items: [],
          operationToken: 'preview-token',
        })}
        onVisibleSelectionChange={() => undefined}
      />,
    )

    expect(html).toContain('Bulk move')
    expect(html).toContain('Assign Work Item')
    expect(html).toContain('Bulk archive')
    expect(html).not.toContain('<option value="assigneeUserId">')
  })

  test('does not send more Work Items than the server takes in one change', () => {
    const many: BulkOperationSelection[] = Array.from({ length: BULK_OPERATION_MAX_ITEMS + 1 }, (_, index) => ({
      expectedRevision: 1,
      label: `Item ${index}`,
      selectionKey: `refero:core-team:item-${index}`,
      teamId: 'core-team',
      workItemId: `item-${index}`,
    }))
    const render = (selected: BulkOperationSelection[]) => renderToStaticMarkup(
      <BulkOperationToolbar
        selectedItems={selected}
        t={createTranslator('en')}
        taskActionRequest={{ actionId: 'archive', projectId: 'refero', requestId: 1 }}
        visibleItems={many}
        workspaceId="workspace-1"
        onApply={async () => partialOperation}
        onPreview={async () => ({
          action: { archived: true, type: 'archive' },
          canApply: true,
          items: [],
          operationToken: 'preview-token',
        })}
        onVisibleSelectionChange={() => undefined}
      />,
    )

    const tooMany = render(many)
    expect(tooMany).toContain('data-testid="bulk-too-many"')
    expect(tooMany).toContain(`Up to ${BULK_OPERATION_MAX_ITEMS} Work Items can be changed at once.`)
    expect(tooMany).toMatch(/<button[^>]*disabled=""[^>]*>Review changes<\/button>/)
    const atLimit = render(many.slice(0, BULK_OPERATION_MAX_ITEMS))
    expect(atLimit).not.toContain('data-testid="bulk-too-many"')
    expect(atLimit).not.toMatch(/<button[^>]*disabled=""[^>]*>Review changes<\/button>/)
  })

  test('hides bulk move when no destination Project is offered', () => {
    const html = renderToStaticMarkup(
      <BulkOperationToolbar
        selectedItems={selections.slice(0, 2)}
        t={createTranslator('en')}
        visibleItems={selections}
        workspaceId="workspace-1"
        onApply={async () => partialOperation}
        onPreview={async () => ({
          action: { archived: true, type: 'archive' },
          canApply: true,
          items: [],
          operationToken: 'preview-token',
        })}
        onVisibleSelectionChange={() => undefined}
      />,
    )

    expect(html).not.toContain('Bulk move')
    expect(html).toContain('Bulk edit')
    expect(html).toContain('Bulk archive')
  })

  test('uses a keyed canonical request as the initial toolbar action', () => {
    const html = renderToStaticMarkup(
      <BulkOperationToolbar
        selectedItems={selections.slice(0, 2)}
        taskActionRequest={{
          actionId: 'assign',
          projectId: 'project-1',
          requestId: 7,
        }}
        t={createTranslator('en')}
        visibleItems={selections}
        workspaceId="workspace-1"
        onApply={async () => partialOperation}
        onPreview={async () => ({
          action: { archived: true, type: 'archive' },
          canApply: true,
          items: [],
          operationToken: 'preview-token',
        })}
        onVisibleSelectionChange={() => undefined}
      />,
    )

    expect(html).toMatch(/<button aria-pressed="true"[^>]*>Assign Work Item<\/button>/)
    expect(html).toContain('Assignee ID')
    expect(html).not.toContain('Status</option>')
  })

  test('waits for an emitted accepted request before activating a canonical mode', () => {
    expect(resolveBulkOperationToolbarActionSelection('move', true)).toEqual({
      requestedActionId: 'move',
    })
    expect(resolveBulkOperationToolbarActionSelection('edit', true)).toEqual({
      immediateAction: 'edit',
    })

    const deniedHtml = renderToStaticMarkup(
      <BulkOperationToolbar
        projectOptions={[{ id: 'project-2', label: 'Project 2' }]}
        selectedItems={selections.slice(0, 2)}
        t={createTranslator('en')}
        visibleItems={selections}
        workspaceId="workspace-1"
        onApply={async () => partialOperation}
        onPreview={async () => ({
          action: { targetProjectId: 'project-2', type: 'move' },
          canApply: true,
          items: [],
          operationToken: 'preview-token',
        })}
        onTaskActionRequest={async () => false}
        onVisibleSelectionChange={() => undefined}
      />,
    )

    expect(deniedHtml).toMatch(/<button aria-pressed="true"[^>]*>Bulk edit<\/button>/)
    expect(deniedHtml).toMatch(/<button aria-pressed="false"[^>]*>Bulk move<\/button>/)
  })

  test('disables selection and actions in read-only mode', () => {
    const html = renderToStaticMarkup(
      <BulkOperationToolbar
        readOnly
        selectedItems={[]}
        t={createTranslator('en')}
        visibleItems={selections}
        workspaceId="workspace-1"
        onVisibleSelectionChange={() => undefined}
      />,
    )

    expect(html).toContain('Select all visible')
    expect(html).toContain('You do not have permission to run bulk operations')
    expect(html.match(/disabled=""/g)?.length).toBeGreaterThanOrEqual(4)
  })
})
