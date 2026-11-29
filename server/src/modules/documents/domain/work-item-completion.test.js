import { expect, test } from 'bun:test';
import { isWorkItemCompletionRelationId, planWorkItemCompletionOperations, } from './work-item-completion';
const workItemId = 'team/team-a/issue/work-item-1';
/**
 * Builds test operation IDs the way a completion event would.
 *
 * @param elementKey - Element key passed by the planner.
 * @returns Operation ID that names the event and the element.
 */
const operationIdFor = (elementKey) => `completion:event-1:${elementKey}`;
/**
 * Builds a relation to the completed Work Item for the planning tests.
 *
 * @param id - Relation ID.
 * @param source - Relation source.
 * @param target - Linked Work Item.
 * @returns Document relation.
 */
function relation(id, source, target = workItemId) {
    return {
        createdAt: '2026-11-22T00:00:00.000Z',
        createdByUserId: 'owner@example.com',
        id,
        source,
        target: { kind: 'work-item', workItemId: target },
    };
}
/** Common Document fields the planner does not read. */
const base = {
    schemaVersion: 1,
    id: 'document-1',
    scope: { type: 'workspace' },
    title: 'Minutes',
    revision: 3,
    position: 'a0',
    favorite: false,
    capabilities: {
        canView: true,
        canEdit: true,
        canComment: true,
        canShare: false,
        canManagePermissions: false,
        canArchive: false,
        canRestore: false,
        canExport: true,
    },
    permission: { mode: 'inherit', memberGrants: [] },
    createdByUserId: 'owner@example.com',
    updatedByUserId: 'owner@example.com',
    createdAt: '2026-11-22T00:00:00.000Z',
    updatedAt: '2026-11-22T00:00:00.000Z',
};
test('checks only the checklist items turned into the completed Work Item', () => {
    const page = {
        ...base,
        kind: 'page',
        blocks: [{
                id: 'actions',
                type: 'checklist',
                items: [
                    { id: 'linked', text: 'Send the estimate', checked: false },
                    { id: 'other', text: 'Book the room', checked: false },
                    { id: 'other-work-item', text: 'Write notes', checked: false },
                ],
            }],
        relations: [
            relation('checklist-item:actions:linked', { kind: 'block', blockId: 'actions' }),
            relation('plain-link', { kind: 'block', blockId: 'actions' }),
            relation('checklist-item:actions:other-work-item', { kind: 'block', blockId: 'actions' }, 'team/team-a/issue/work-item-2'),
        ],
    };
    expect(planWorkItemCompletionOperations(page, workItemId, operationIdFor)).toEqual({
        elementKeys: ['item:actions:linked'],
        operations: [{
                type: 'update-block',
                operationId: 'completion:event-1:block:actions',
                blockId: 'actions',
                block: {
                    id: 'actions',
                    type: 'checklist',
                    items: [
                        { id: 'linked', text: 'Send the estimate', checked: true },
                        { id: 'other', text: 'Book the room', checked: false },
                        { id: 'other-work-item', text: 'Write notes', checked: false },
                    ],
                },
            }],
    });
});
test('changes nothing when the linked item is already checked or was deleted', () => {
    const page = {
        ...base,
        kind: 'page',
        blocks: [{
                id: 'actions',
                type: 'checklist',
                items: [{ id: 'linked', text: 'Send the estimate', checked: true }],
            }],
        relations: [
            relation('checklist-item:actions:linked', { kind: 'block', blockId: 'actions' }),
            relation('checklist-item:actions:deleted', { kind: 'block', blockId: 'actions' }),
        ],
    };
    expect(planWorkItemCompletionOperations(page, workItemId, operationIdFor))
        .toEqual({ operations: [], elementKeys: [] });
});
test('marks the linked Whiteboard note done and ignores Work Item cards', () => {
    const whiteboard = {
        ...base,
        kind: 'whiteboard',
        whiteboard: {
            objects: [
                { id: 'note-1', type: 'note', text: 'Fix it', bounds: { x: 0, y: 0, width: 100, height: 80 }, zIndex: 1 },
                { id: 'card-1', type: 'work-item', workItemId, bounds: { x: 0, y: 0, width: 100, height: 80 }, zIndex: 2 },
            ],
            connectors: [],
            frames: [],
        },
        relations: [
            relation('whiteboard-note:note-1', { kind: 'whiteboard-object', objectId: 'note-1' }),
            relation('whiteboard-note:card-1', { kind: 'whiteboard-object', objectId: 'card-1' }),
        ],
    };
    expect(planWorkItemCompletionOperations(whiteboard, workItemId, operationIdFor)).toEqual({
        elementKeys: ['object:note-1'],
        operations: [{
                type: 'update-object',
                operationId: 'completion:event-1:object:note-1',
                objectId: 'note-1',
                object: {
                    id: 'note-1',
                    type: 'note',
                    text: 'Fix it',
                    bounds: { x: 0, y: 0, width: 100, height: 80 },
                    zIndex: 1,
                    done: true,
                },
            }],
    });
});
test('checks only the eligible items of a block on a redelivered event', () => {
    const page = {
        ...base,
        kind: 'page',
        blocks: [{
                id: 'actions',
                type: 'checklist',
                items: [
                    { id: 'first', text: 'Send the estimate', checked: false },
                    { id: 'reopened', text: 'Book the room', checked: false },
                ],
            }],
        relations: [
            relation('checklist-item:actions:first', { kind: 'block', blockId: 'actions' }),
            relation('checklist-item:actions:reopened', { kind: 'block', blockId: 'actions' }),
        ],
    };
    const plan = planWorkItemCompletionOperations(page, workItemId, operationIdFor, (elementKey) => elementKey === 'item:actions:first');
    expect(plan.elementKeys).toEqual(['item:actions:first']);
    expect(plan.operations).toEqual([{
            type: 'update-block',
            operationId: 'completion:event-1:block:actions',
            blockId: 'actions',
            block: {
                id: 'actions',
                type: 'checklist',
                items: [
                    { id: 'first', text: 'Send the estimate', checked: true },
                    { id: 'reopened', text: 'Book the room', checked: false },
                ],
            },
        }]);
});
test('recognizes only checklist item and note relation IDs', () => {
    expect(isWorkItemCompletionRelationId('checklist-item:block:item')).toBe(true);
    expect(isWorkItemCompletionRelationId('whiteboard-note:note-1')).toBe(true);
    expect(isWorkItemCompletionRelationId('system:whiteboard-work-item:card-1')).toBe(false);
    expect(isWorkItemCompletionRelationId('plain-link')).toBe(false);
});
