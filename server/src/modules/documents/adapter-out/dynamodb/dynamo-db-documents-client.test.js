import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { TransactWriteCommand, } from '@aws-sdk/lib-dynamodb';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { createMutationAuditContext } from '../../../audit/audit';
import { createOrgStructureKey } from '../../../directory/adapter-out/dynamodb/org-structure-item';
import { assertValidDataMigrationRegistry, runDataMigration, verifyDataMigration, } from '../../../data-migration';
import { createManualClock, createMemoryCheckpointStore, } from '../../../data-migration/test-support/data-migration-fakes';
import { documentCommentParticipantIndexMigration } from '../../document-comment-participant-index-migration';
import { markdownInspector } from '../../application/markdown-inspector';
import { createCommentParticipantItem } from './document-comment-records';
import { DOCUMENT_MAX_BACKLINK_CHANGE_COUNT, DOCUMENT_MAX_BACKLINK_COUNT, DOCUMENT_MAX_ELEMENT_LINK_COUNT, DOCUMENT_MAX_ITEM_BYTES, createDocumentSearchAccessReadContext, DynamoDbDocumentsClient, reduceDocumentOperations, renderDocumentExport, renderPublicDocumentExport, validateDocumentPayload, } from '../../documents';
const ownerAccess = {
    memberKey: 'owner@example.com',
    workspaceRole: 'owner',
};
const ownerShareAccess = {
    ...ownerAccess,
    authorizationSnapshots: [{
            workspaceId: 'workspace-1',
            workspaceMemberKey: 'owner@example.com',
            workspaceMemberVersion: 1,
        }],
};
test('preserves a DynamoDB transaction conflict as a storage failure', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    memory.beforeTransaction(() => {
        throw transactionCancellationError([
            'None',
            'TransactionConflict',
        ]);
    });
    await expect(client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Transaction conflict',
        blocks: [],
    })).rejects.toMatchObject({
        status: 503,
        code: 'DocumentsStoreError',
    });
});
test('preserves mixed DynamoDB cancellation reasons as a storage failure', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    memory.beforeTransaction(() => {
        throw transactionCancellationError([
            'ConditionalCheckFailed',
            'ProvisionedThroughputExceeded',
        ]);
    });
    await expect(client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Mixed cancellation',
        blocks: [],
    })).rejects.toMatchObject({
        status: 503,
        code: 'DocumentsStoreError',
    });
});
test('keeps a pure conditional transaction cancellation as a semantic conflict', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    memory.beforeTransaction(() => {
        throw transactionCancellationError([
            'None',
            'ConditionalCheckFailed',
        ]);
    });
    await expect(client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Conditional conflict',
        blocks: [],
    })).rejects.toMatchObject({
        status: 409,
        code: 'DocumentCreateConflict',
    });
});
test('retries transaction conflicts in every bounded document mutation loop', async () => {
    const memory = createMemoryDocumentClient();
    seedOwnerAuthorization(memory);
    const client = createClient(memory);
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerShareAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Retryable transaction conflicts',
        blocks: [{
                id: 'block-1',
                type: 'paragraph',
                text: 'Before',
            }],
    });
    let injectedFailures = 0;
    const failNextTransaction = (cancellationReasonCodes) => {
        memory.beforeTransaction(() => {
            injectedFailures += 1;
            throw transactionCancellationError(cancellationReasonCodes);
        });
    };
    failNextTransaction([
        'None',
        'TransactionConflict',
    ]);
    await expect(client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerShareAccess,
        input: {
            baseRevision: document.revision,
            clientId: 'editor-1',
            operations: [{
                    operationId: 'retryable-transaction-operation',
                    type: 'update-block',
                    blockId: 'block-1',
                    block: {
                        id: 'block-1',
                        type: 'paragraph',
                        text: 'After',
                    },
                }],
        },
    })).resolves.toMatchObject({
        documentId: document.id,
        revision: 2,
    });
    failNextTransaction([
        'ConditionalCheckFailed',
        'TransactionConflict',
    ]);
    await expect(client.updatePreference({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerShareAccess,
        favorite: true,
    })).resolves.toMatchObject({
        documentId: document.id,
        favorite: true,
    });
    failNextTransaction([
        'TransactionConflict',
        'None',
    ]);
    await expect(client.createPublicShare({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerShareAccess,
        expiresAt: '2026-07-19T00:00:00.000Z',
        idempotencyKey: 'retryable-transaction-share',
    })).resolves.toMatchObject({
        share: {
            documentId: document.id,
        },
    });
    expect(injectedFailures).toBe(3);
});
test('returns a storage failure after transaction conflict retries are exhausted', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Transaction conflict exhaustion',
        blocks: [{
                id: 'block-1',
                type: 'paragraph',
                text: 'Before',
            }],
    });
    let attempts = 0;
    const rejectTransaction = () => {
        attempts += 1;
        memory.beforeTransaction(rejectTransaction);
        throw transactionCancellationError([
            'None',
            'TransactionConflict',
        ]);
    };
    memory.beforeTransaction(rejectTransaction);
    await expect(client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        input: {
            baseRevision: document.revision,
            clientId: 'editor-1',
            operations: [{
                    operationId: 'transaction-conflict-exhaustion',
                    type: 'update-block',
                    blockId: 'block-1',
                    block: {
                        id: 'block-1',
                        type: 'paragraph',
                        text: 'After',
                    },
                }],
        },
    })).rejects.toMatchObject({
        status: 503,
        code: 'DocumentsStoreError',
    });
    expect(attempts).toBe(6);
});
test('does not retry transaction conflicts mixed with non-retryable reasons', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Non-retryable transaction cancellation',
        blocks: [{
                id: 'block-1',
                type: 'paragraph',
                text: 'Before',
            }],
    });
    const reasonSets = [
        [
            'TransactionConflict',
            'ValidationError',
        ],
        [
            'TransactionConflict',
            'ProvisionedThroughputExceeded',
        ],
        [
            'TransactionConflict',
            'UnexpectedReason',
        ],
    ];
    for (const [index, cancellationReasonCodes] of reasonSets.entries()) {
        let attempts = 0;
        memory.beforeTransaction(() => {
            attempts += 1;
            throw transactionCancellationError(cancellationReasonCodes);
        });
        await expect(client.applyOperations({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerAccess,
            input: {
                baseRevision: document.revision,
                clientId: 'editor-1',
                operations: [{
                        operationId: `non-retryable-cancellation-${index}`,
                        type: 'update-block',
                        blockId: 'block-1',
                        block: {
                            id: 'block-1',
                            type: 'paragraph',
                            text: 'After',
                        },
                    }],
            },
        })).rejects.toMatchObject({
            status: 503,
            code: 'DocumentsStoreError',
        });
        expect(attempts).toBe(1);
    }
});
test('merges stale-base operations on independent elements and rejects a same-element conflict atomically', () => {
    const document = createPage();
    const first = reduceDocumentOperations({
        document,
        elementRevisions: { 'block:block-a': 1, 'block:block-b': 1 },
        baseRevision: 1,
        nextRevision: 2,
        operations: [{
                type: 'update-block',
                operationId: 'operation-a',
                blockId: 'block-a',
                block: { id: 'block-a', type: 'paragraph', text: 'A2' },
            }],
    });
    const merged = reduceDocumentOperations({
        document: first.document,
        elementRevisions: first.elementRevisions,
        baseRevision: 1,
        nextRevision: 3,
        operations: [{
                type: 'update-block',
                operationId: 'operation-b',
                blockId: 'block-b',
                block: { id: 'block-b', type: 'paragraph', text: 'B2' },
            }],
    });
    expect(merged.document).toMatchObject({
        revision: 3,
        blocks: [
            { id: 'block-a', text: 'A2' },
            { id: 'block-b', text: 'B2' },
        ],
    });
    const beforeConflict = structuredClone(merged.document);
    expect(() => reduceDocumentOperations({
        document: merged.document,
        elementRevisions: merged.elementRevisions,
        baseRevision: 1,
        nextRevision: 4,
        operations: [
            {
                type: 'update-block',
                operationId: 'operation-conflict',
                blockId: 'block-a',
                block: { id: 'block-a', type: 'paragraph', text: 'stale' },
            },
            {
                type: 'update-block',
                operationId: 'operation-would-have-succeeded',
                blockId: 'block-b',
                block: { id: 'block-b', type: 'paragraph', text: 'not applied' },
            },
        ],
    })).toThrow(expect.objectContaining({
        code: 'DocumentOperationConflict',
        status: 409,
        details: {
            conflicts: [
                expect.objectContaining({
                    operationId: 'operation-conflict',
                    elementType: 'block',
                    elementId: 'block-a',
                    updatedRevision: 2,
                    baseRevision: 1,
                }),
                expect.objectContaining({
                    operationId: 'operation-would-have-succeeded',
                    elementType: 'block',
                    elementId: 'block-b',
                    updatedRevision: 3,
                    baseRevision: 1,
                }),
            ],
        },
    }));
    expect(merged.document).toEqual(beforeConflict);
});
test('conflicts stale block and object deletion with concurrent source relation updates', () => {
    const page = createPage({
        relations: [{
                id: 'block-relation',
                source: { kind: 'block', blockId: 'block-a' },
                target: { kind: 'goal', goalId: 'goal-1' },
                createdByUserId: 'owner@example.com',
                createdAt: '2026-07-18T00:00:00.000Z',
            }],
    });
    const pageRelationUpdated = reduceDocumentOperations({
        document: page,
        elementRevisions: {
            'block:block-a': 1,
            'block:block-b': 1,
            'relation:block-relation': 1,
        },
        baseRevision: 1,
        nextRevision: 2,
        operations: [{
                type: 'upsert-relation',
                operationId: 'update-block-relation',
                relation: {
                    ...page.relations[0],
                    target: { kind: 'goal', goalId: 'goal-2' },
                },
            }],
    });
    expect(() => reduceDocumentOperations({
        document: pageRelationUpdated.document,
        elementRevisions: pageRelationUpdated.elementRevisions,
        baseRevision: 1,
        nextRevision: 3,
        operations: [{
                type: 'delete-block',
                operationId: 'stale-delete-block',
                blockId: 'block-a',
            }],
    })).toThrow(expect.objectContaining({
        code: 'DocumentOperationConflict',
        details: {
            conflicts: [
                expect.objectContaining({
                    operationId: 'stale-delete-block',
                    elementType: 'relation',
                    elementId: 'block-relation',
                    updatedRevision: 2,
                }),
            ],
        },
    }));
    const pageDeleted = reduceDocumentOperations({
        document: pageRelationUpdated.document,
        elementRevisions: pageRelationUpdated.elementRevisions,
        baseRevision: 2,
        nextRevision: 3,
        operations: [{
                type: 'delete-block',
                operationId: 'delete-block',
                blockId: 'block-a',
            }],
    });
    expect(pageDeleted.document.relations).toEqual([]);
    expect(pageDeleted.elementRevisions['relation:block-relation']).toBe(3);
    const whiteboard = createWhiteboard();
    whiteboard.relations = [{
            id: 'object-relation',
            source: { kind: 'whiteboard-object', objectId: 'object-1' },
            target: { kind: 'project', projectId: 'project-1' },
            createdByUserId: 'owner@example.com',
            createdAt: '2026-07-18T00:00:00.000Z',
        }];
    const objectRelationUpdated = reduceDocumentOperations({
        document: whiteboard,
        elementRevisions: {
            'object:object-1': 1,
            'relation:object-relation': 1,
        },
        baseRevision: 1,
        nextRevision: 2,
        operations: [{
                type: 'upsert-relation',
                operationId: 'update-object-relation',
                relation: {
                    ...whiteboard.relations[0],
                    target: { kind: 'project', projectId: 'project-2' },
                },
            }],
    });
    expect(() => reduceDocumentOperations({
        document: objectRelationUpdated.document,
        elementRevisions: objectRelationUpdated.elementRevisions,
        baseRevision: 1,
        nextRevision: 3,
        operations: [{
                type: 'delete-object',
                operationId: 'stale-delete-object',
                objectId: 'object-1',
            }],
    })).toThrow(expect.objectContaining({
        code: 'DocumentOperationConflict',
        details: {
            conflicts: [
                expect.objectContaining({
                    operationId: 'stale-delete-object',
                    elementType: 'relation',
                    elementId: 'object-relation',
                    updatedRevision: 2,
                }),
            ],
        },
    }));
    const objectDeleted = reduceDocumentOperations({
        document: objectRelationUpdated.document,
        elementRevisions: objectRelationUpdated.elementRevisions,
        baseRevision: 2,
        nextRevision: 3,
        operations: [{
                type: 'delete-object',
                operationId: 'delete-object',
                objectId: 'object-1',
            }],
    });
    expect(objectDeleted.document.relations).toEqual([]);
    expect(objectDeleted.elementRevisions['relation:object-relation']).toBe(3);
});
test('stores operation receipts for idempotent retry and rejects operation ID reuse', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Operations',
        blocks: [
            { id: 'block-a', type: 'paragraph', text: 'A1' },
            { id: 'block-b', type: 'paragraph', text: 'B1' },
        ],
    });
    const firstInput = {
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'editor-1',
            operations: [{
                    type: 'update-block',
                    operationId: 'operation-1',
                    blockId: 'block-a',
                    block: { id: 'block-a', type: 'paragraph', text: 'A2' },
                }],
        },
    };
    const mixedInput = {
        ...firstInput,
        input: {
            ...firstInput.input,
            operations: [
                ...firstInput.input.operations,
                {
                    type: 'update-block',
                    operationId: 'operation-pending',
                    blockId: 'block-b',
                    block: {
                        id: 'block-b',
                        type: 'paragraph',
                        text: 'B pending',
                    },
                },
            ],
        },
    };
    const first = await client.applyOperations(firstInput);
    const preflightReplay = await client.prepareOperations(firstInput);
    const mixedPreflight = await client.prepareOperations(mixedInput);
    const retry = await client.applyOperations(firstInput);
    const merged = await client.applyOperations(mixedInput);
    const mixedReplay = await client.prepareOperations(mixedInput);
    const lateRetry = await client.applyOperations(firstInput);
    expect(first.revision).toBe(2);
    expect(preflightReplay).toEqual({
        replay: first,
    });
    expect(mixedPreflight).toEqual({
        pendingInput: {
            ...firstInput.input,
            operations: [{
                    type: 'update-block',
                    operationId: 'operation-pending',
                    blockId: 'block-b',
                    block: {
                        id: 'block-b',
                        type: 'paragraph',
                        text: 'B pending',
                    },
                }],
        },
    });
    expect(retry.revision).toBe(2);
    expect(merged.revision).toBe(3);
    expect(mixedReplay).toEqual({
        replay: merged,
    });
    expect(lateRetry.revision).toBe(2);
    expect(memory.items().filter(({ entryType }) => entryType === 'document-version')).toHaveLength(3);
    expect(memory.items().filter(({ entryType }) => entryType === 'document-operation')).toHaveLength(2);
    await expect(client.applyOperations({
        ...firstInput,
        input: {
            ...firstInput.input,
            operations: [{
                    type: 'update-block',
                    operationId: 'operation-1',
                    blockId: 'block-a',
                    block: { id: 'block-a', type: 'paragraph', text: 'different payload' },
                }],
        },
    })).rejects.toMatchObject({
        code: 'DocumentOperationIdempotencyConflict',
        status: 409,
    });
    await expect(client.applyOperations({
        ...firstInput,
        input: {
            baseRevision: 1,
            clientId: 'editor-3',
            operations: [{
                    type: 'update-block',
                    operationId: 'operation-3',
                    blockId: 'block-a',
                    block: { id: 'block-a', type: 'paragraph', text: 'stale edit' },
                }],
        },
    })).rejects.toMatchObject({
        code: 'DocumentOperationConflict',
        status: 409,
    });
});
test('reuses an operation ID after its retained receipt has logically expired', async () => {
    const memory = createMemoryDocumentClient();
    let now = new Date('2026-07-18T00:00:00.000Z');
    const client = createClient(memory, () => now);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Expired operation receipt',
        blocks: [{
                id: 'block-a',
                type: 'paragraph',
                text: 'A1',
            }],
    });
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'editor-1',
            operations: [{
                    type: 'update-block',
                    operationId: 'reusable-operation',
                    blockId: 'block-a',
                    block: {
                        id: 'block-a',
                        type: 'paragraph',
                        text: 'A2',
                    },
                }],
        },
    });
    now = new Date('2026-08-18T00:00:00.000Z');
    const reused = await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 2,
            clientId: 'editor-2',
            operations: [{
                    type: 'update-block',
                    operationId: 'reusable-operation',
                    blockId: 'block-a',
                    block: {
                        id: 'block-a',
                        type: 'paragraph',
                        text: 'A3',
                    },
                }],
        },
    });
    expect(reused.revision).toBe(3);
    expect(memory.items().filter(({ entryType }) => entryType === 'document-operation')).toEqual([
        expect.objectContaining({
            clientId: 'editor-2',
            operationId: 'reusable-operation',
            revision: 3,
            createdAt: now.toISOString(),
            expiresAtEpoch: Math.floor(now.getTime() / 1_000) +
                30 * 24 * 60 * 60,
        }),
    ]);
});
test('fails closed when an operation receipt row is malformed', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Malformed operation receipt',
        blocks: [{
                id: 'block-a',
                type: 'paragraph',
                text: 'Before',
            }],
    });
    const request = {
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'editor-1',
            operations: [{
                    type: 'update-block',
                    operationId: 'malformed-receipt',
                    blockId: 'block-a',
                    block: {
                        id: 'block-a',
                        type: 'paragraph',
                        text: 'After',
                    },
                }],
        },
    };
    await client.applyOperations(request);
    const receipt = memory.items().find((item) => item.entryType === 'document-operation' &&
        item.operationId === 'malformed-receipt');
    if (receipt === undefined) {
        throw new Error('Expected a stored operation receipt.');
    }
    memory.put({
        ...receipt,
        revision: 'invalid',
    });
    await expect(client.prepareOperations(request)).rejects.toMatchObject({
        status: 503,
        code: 'InvalidStoredDocumentData',
    });
});
test('rejects an operation receipt that expires after API preflight', async () => {
    const memory = createMemoryDocumentClient();
    let now = new Date('2026-07-18T00:00:00.000Z');
    const client = createClient(memory, () => now);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Receipt expiry boundary',
        blocks: [
            {
                id: 'block-a',
                type: 'paragraph',
                text: 'A1',
            },
            {
                id: 'block-b',
                type: 'paragraph',
                text: 'B1',
            },
        ],
    });
    const committedOperation = {
        type: 'update-block',
        operationId: 'committed-operation',
        blockId: 'block-a',
        block: {
            id: 'block-a',
            type: 'paragraph',
            text: 'A2',
        },
    };
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'editor-1',
            operations: [
                committedOperation,
            ],
        },
    });
    const pendingOperation = {
        type: 'update-block',
        operationId: 'pending-operation',
        blockId: 'block-b',
        block: {
            id: 'block-b',
            type: 'paragraph',
            text: 'B2',
        },
    };
    const receipt = memory.items().find((item) => item.entryType ===
        'document-operation' &&
        item.operationId ===
            committedOperation.operationId);
    const expiresAtEpoch = receipt?.expiresAtEpoch;
    expect(typeof expiresAtEpoch).toBe('number');
    now = new Date(Number(expiresAtEpoch) * 1_000 - 1);
    const input = {
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'editor-1',
            operations: [
                committedOperation,
                pendingOperation,
            ],
        },
    };
    await expect(client.prepareOperations(input)).resolves.toMatchObject({
        pendingInput: {
            operations: [
                pendingOperation,
            ],
        },
    });
    now = new Date(Number(expiresAtEpoch) * 1_000);
    await expect(client.applyOperations({
        ...input,
        validatedPendingOperationIds: [
            pendingOperation.operationId,
        ],
    })).rejects.toMatchObject({
        code: 'DocumentOperationPreflightChanged',
        status: 409,
    });
    await expect(client.get({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
    })).resolves.toMatchObject({
        revision: 2,
        blocks: [
            expect.objectContaining({
                id: 'block-a',
                text: 'A2',
            }),
            expect.objectContaining({
                id: 'block-b',
                text: 'B1',
            }),
        ],
    });
});
test('binds Goal validation revisions to create, update, version restore, and archive restore commits', async () => {
    {
        const memory = createMemoryDocumentClient();
        seedPlanningAuthorization(memory, 1);
        const client = createClient(memory);
        memory.beforeTransaction(() => {
            seedPlanningAuthorization(memory, 2);
        });
        await expect(client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            title: 'Guarded create',
            blocks: [],
            relations: [
                createGoalRelation('goal-create'),
            ],
            relationTargetAuthorizationSnapshots: [
                planningAuthorizationSnapshot(1),
            ],
        })).rejects.toMatchObject({
            code: 'DocumentAuthorizationChanged',
            status: 409,
        });
        expect(memory.items().filter(({ entryType }) => entryType === 'document')).toEqual([]);
    }
    {
        const memory = createMemoryDocumentClient();
        const client = createClient(memory);
        const created = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            title: 'Guarded update',
            blocks: [],
        });
        seedPlanningAuthorization(memory, 1);
        memory.beforeTransaction(() => {
            seedPlanningAuthorization(memory, 2);
        });
        await expect(client.applyOperations({
            workspaceId: 'workspace-1',
            documentId: created.id,
            access: ownerAccess,
            input: {
                baseRevision: 1,
                clientId: 'editor-1',
                operations: [{
                        operationId: 'guarded-goal-update',
                        type: 'upsert-relation',
                        relation: createGoalRelation('goal-update'),
                    }],
            },
            relationTargetAuthorizationSnapshots: [
                planningAuthorizationSnapshot(1),
            ],
        })).rejects.toMatchObject({
            code: 'DocumentAuthorizationChanged',
            status: 409,
        });
        expect(await client.get({
            workspaceId: 'workspace-1',
            documentId: created.id,
            access: ownerAccess,
        })).toMatchObject({
            revision: 1,
            relations: [],
        });
        expect(memory.items().filter(({ entryType }) => entryType ===
            'document-operation')).toEqual([]);
    }
    {
        const memory = createMemoryDocumentClient();
        const client = createClient(memory);
        const created = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            title: 'Guarded version restore',
            blocks: [],
            relations: [
                createGoalRelation('goal-version'),
            ],
        });
        const removed = await client.applyOperations({
            workspaceId: 'workspace-1',
            documentId: created.id,
            access: ownerAccess,
            input: {
                baseRevision: 1,
                clientId: 'editor-1',
                operations: [{
                        operationId: 'remove-version-goal',
                        type: 'delete-relation',
                        relationId: 'relation-goal-version',
                    }],
            },
        });
        seedPlanningAuthorization(memory, 1);
        memory.beforeTransaction(() => {
            seedPlanningAuthorization(memory, 2);
        });
        await expect(client.restoreVersion({
            workspaceId: 'workspace-1',
            documentId: created.id,
            versionId: `${created.id}:1`,
            expectedRevision: removed.revision,
            access: ownerAccess,
            validateRelationTargets: async () => [
                planningAuthorizationSnapshot(1),
            ],
        })).rejects.toMatchObject({
            code: 'DocumentAuthorizationChanged',
            status: 409,
        });
        expect(await client.get({
            workspaceId: 'workspace-1',
            documentId: created.id,
            access: ownerAccess,
        })).toMatchObject({
            revision: 2,
            relations: [],
        });
    }
    {
        const memory = createMemoryDocumentClient();
        const client = createClient(memory);
        const created = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            title: 'Guarded archive restore',
            blocks: [],
            relations: [
                createGoalRelation('goal-archive'),
            ],
        });
        const archived = await client.archive({
            workspaceId: 'workspace-1',
            documentId: created.id,
            expectedRevision: 1,
            access: ownerAccess,
        });
        seedPlanningAuthorization(memory, 1);
        memory.beforeTransaction(() => {
            seedPlanningAuthorization(memory, 2);
        });
        await expect(client.restoreArchived({
            workspaceId: 'workspace-1',
            documentId: created.id,
            expectedRevision: archived.revision,
            access: ownerAccess,
            relationTargetAuthorizationSnapshots: [
                planningAuthorizationSnapshot(1),
            ],
        })).rejects.toMatchObject({
            code: 'DocumentAuthorizationChanged',
            status: 409,
        });
        expect(await client.get({
            workspaceId: 'workspace-1',
            documentId: created.id,
            access: ownerAccess,
            includeArchived: true,
        })).toMatchObject({
            revision: 2,
            archivedAt: '2026-07-18T00:00:00.000Z',
        });
    }
});
test('compacts deleted element revisions while rejecting bases older than the conflict floor', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Compaction',
        blocks: [{ id: 'block-live', type: 'paragraph', text: 'live' }],
    });
    let revision = created.revision;
    const firstInsert = {
        baseRevision: revision,
        clientId: 'compaction-editor',
        operations: [{
                block: {
                    id: 'temporary-0',
                    type: 'paragraph',
                    text: 'temporary',
                },
                index: 1,
                operationId: 'insert-temporary-0',
                type: 'insert-block',
            }],
    };
    for (let index = 0; index < 70; index += 1) {
        const blockId = `temporary-${index}`;
        const inserted = await client.applyOperations({
            workspaceId: 'workspace-1',
            documentId: created.id,
            access: ownerAccess,
            input: index === 0
                ? firstInsert
                : {
                    baseRevision: revision,
                    clientId: 'compaction-editor',
                    operations: [{
                            block: {
                                id: blockId,
                                type: 'paragraph',
                                text: 'temporary',
                            },
                            index: 1,
                            operationId: `insert-${blockId}`,
                            type: 'insert-block',
                        }],
                },
        });
        revision = inserted.revision;
        const deleted = await client.applyOperations({
            workspaceId: 'workspace-1',
            documentId: created.id,
            access: ownerAccess,
            input: {
                baseRevision: revision,
                clientId: 'compaction-editor',
                operations: [{
                        blockId,
                        operationId: `delete-${blockId}`,
                        type: 'delete-block',
                    }],
            },
        });
        revision = deleted.revision;
    }
    const stored = memory.items().find(({ entryType }) => entryType === 'document');
    expect(Object.keys(stored?.elementRevisions).length).toBeLessThan(20);
    expect(stored?.operationConflictFloorRevision).toBeGreaterThan(1);
    await expect(client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'stale-editor',
            operations: [{
                    block: {
                        id: 'temporary-0',
                        type: 'paragraph',
                        text: 'stale resurrection',
                    },
                    index: 1,
                    operationId: 'stale-resurrection',
                    type: 'insert-block',
                }],
        },
    })).rejects.toMatchObject({
        code: 'DocumentOperationHistoryCompacted',
        status: 409,
    });
    const replayed = await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: firstInsert,
    });
    expect(replayed.revision).toBe(2);
});
test('creates an immutable version for every mutation and restores an old snapshot as a new revision', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Versions',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'original' }],
    });
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'editor-1',
            operations: [{
                    type: 'update-block',
                    operationId: 'operation-1',
                    blockId: 'block-a',
                    block: { id: 'block-a', type: 'paragraph', text: 'edited' },
                }],
        },
    });
    const restored = await client.restoreVersion({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        versionId: `${created.id}:1`,
        expectedRevision: 2,
        validateRelationTargets: async () => undefined,
    });
    const versions = await client.listVersions({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
    });
    expect(restored).toMatchObject({
        revision: 3,
        blocks: [{ id: 'block-a', text: 'original' }],
    });
    expect(versions.versions.map(({ revision, reason }) => ({ revision, reason }))).toEqual([
        { revision: 3, reason: 'restore' },
        { revision: 2, reason: 'edit' },
        { revision: 1, reason: 'create' },
    ]);
});
test('replaces a page title and body in one revision and drops links owned by removed blocks', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const relation = (id, source) => ({
        id,
        source,
        target: { kind: 'project', projectId: 'project-1' },
        createdByUserId: 'owner@example.com',
        createdAt: '2026-01-01T00:00:00.000Z',
    });
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Plan',
        blocks: [
            { id: 'block-a', type: 'paragraph', text: 'kept link' },
            { id: 'block-b', type: 'paragraph', text: 'old' },
        ],
        relations: [
            relation('relation-root', { kind: 'document' }),
            relation('relation-block', { kind: 'block', blockId: 'block-b' }),
        ],
    });
    const folder = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'folder',
        scope: { type: 'workspace' },
        title: 'Folder',
    });
    const replaced = await client.replaceContent({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        expectedRevision: 1,
        title: ' Plan v2 ',
        blocks: [{ id: 'block-c', type: 'heading', level: 1, text: 'New' }],
    });
    const titleOnly = await client.replaceContent({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        expectedRevision: 2,
        title: 'Plan v3',
    });
    const versions = await client.listVersions({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
    });
    expect(replaced).toMatchObject({
        revision: 2,
        title: 'Plan v2',
        blocks: [{ id: 'block-c', type: 'heading', level: 1, text: 'New' }],
    });
    expect(replaced.relations.map(({ id }) => id)).toEqual(['relation-root']);
    expect(titleOnly).toMatchObject({ revision: 3, title: 'Plan v3', blocks: [{ id: 'block-c' }] });
    expect(versions.versions.map(({ revision, reason }) => ({ revision, reason }))).toEqual([
        { revision: 3, reason: 'edit' },
        { revision: 2, reason: 'edit' },
        { revision: 1, reason: 'create' },
    ]);
    await expect(client.replaceContent({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        expectedRevision: 2,
        title: 'Stale',
    })).rejects.toMatchObject({ status: 409, code: 'DocumentRevisionConflict' });
    await expect(client.replaceContent({
        workspaceId: 'workspace-1',
        documentId: folder.id,
        access: ownerAccess,
        expectedRevision: 1,
        title: 'Folder body',
    })).rejects.toMatchObject({ status: 400, code: 'UnsupportedDocumentContent' });
    await expect(client.replaceContent({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: { memberKey: 'guest@example.com', workspaceRole: 'guest' },
        expectedRevision: 3,
        title: 'Guest edit',
    })).rejects.toMatchObject({ status: 403, code: 'DocumentEditDenied' });
});
test('keeps an editor\'s pending block edit valid across a title-only replacement', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Plan',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'old' }],
    });
    await client.replaceContent({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        expectedRevision: 1,
        title: 'Plan v2',
    });
    await expect(client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'editor-1',
            operations: [{
                    operationId: 'pending-edit',
                    type: 'update-block',
                    blockId: 'block-a',
                    block: { id: 'block-a', type: 'paragraph', text: 'edited' },
                }],
        },
    })).resolves.toMatchObject({ revision: 3 });
});
test('refuses a pending block edit after a replacement changed that block\'s content', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Plan',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'old' }],
    });
    await client.replaceContent({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        expectedRevision: 1,
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'replaced' }],
    });
    await expect(client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'editor-1',
            operations: [{
                    operationId: 'pending-edit',
                    type: 'update-block',
                    blockId: 'block-a',
                    block: { id: 'block-a', type: 'paragraph', text: 'edited' },
                }],
        },
    })).rejects.toMatchObject({ status: 409 });
});
test('fails closed on a content replacement receipt with invalid values', async () => {
    for (const broken of [{ revision: 0 }, { expiresAtEpoch: -1 }, { revision: 1.5 }]) {
        const memory = createMemoryDocumentClient();
        const client = createClient(memory);
        const created = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            title: 'Plan',
            blocks: [{ id: 'block-a', type: 'paragraph', text: 'old' }],
        });
        const write = {
            workspaceId: 'workspace-1',
            documentId: created.id,
            access: ownerAccess,
            expectedRevision: 1,
            blocks: [{ id: 'block-b', type: 'paragraph', text: 'new' }],
            idempotencyKey: 'key-1',
            idempotencyFingerprint: 'fingerprint-1',
        };
        await client.replaceContent(write);
        const receipt = memory.items().find((item) => item.entryType === 'document-content-replace-receipt');
        expect(receipt).toBeDefined();
        memory.put({ ...receipt, ...broken });
        await expect(client.replaceContent(write)).rejects.toMatchObject({ status: 503, code: 'InvalidStoredDocumentData' });
    }
});
test('returns the saved Document when a keyed content replacement is retried', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Plan',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'old' }],
    });
    const write = {
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        expectedRevision: 1,
        blocks: [{ id: 'block-b', type: 'paragraph', text: 'new' }],
        idempotencyKey: 'key-1',
        idempotencyFingerprint: 'fingerprint-1',
    };
    const first = await client.replaceContent(write);
    const retried = await client.replaceContent(write);
    expect(first.revision).toBe(2);
    expect(retried).toMatchObject({ revision: 2, blocks: [{ id: 'block-b', text: 'new' }] });
    await expect(client.replaceContent({ ...write, idempotencyFingerprint: 'fingerprint-2' }))
        .rejects.toMatchObject({ status: 409, code: 'IdempotencyKeyReused' });
    await expect(client.replaceContent({ ...write, idempotencyKey: 'key-2', idempotencyFingerprint: 'fingerprint-2' }))
        .rejects.toMatchObject({ status: 409, code: 'DocumentRevisionConflict' });
    // After another write, a retry never answers with a revision this writer did not save.
    await client.replaceContent({ ...write, expectedRevision: 2, title: 'Other', idempotencyKey: 'key-3', idempotencyFingerprint: 'fingerprint-3' });
    await expect(client.replaceContent(write)).rejects.toMatchObject({ status: 409, code: 'DocumentRevisionConflict' });
});
test('stores operation deltas with retention and periodically compacts them into restorable snapshots', async () => {
    const memory = createMemoryDocumentClient();
    let currentTime = new Date('2026-07-18T00:00:00.000Z');
    const client = createClient(memory, () => currentTime);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Compact versions',
        blocks: [{
                id: 'block-a',
                type: 'paragraph',
                text: 'original',
            }],
    });
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'editor-1',
            operations: [{
                    type: 'update-block',
                    operationId: 'operation-1',
                    blockId: 'block-a',
                    block: {
                        id: 'block-a',
                        type: 'paragraph',
                        text: 'edited',
                    },
                }],
        },
    });
    expect(memory.items().filter(({ entryType }) => entryType ===
        'document-version-snapshot')).toHaveLength(1);
    expect(memory.items().filter(({ entryType }) => entryType === 'document-version-delta')).toEqual([
        expect.objectContaining({
            baseRevision: 1,
            expiresAtEpoch: expect.any(Number),
            version: expect.objectContaining({
                revision: 2,
            }),
            operations: [
                expect.objectContaining({
                    operationId: 'operation-1',
                }),
            ],
        }),
    ]);
    expect(memory.items().find(({ entryType }) => entryType === 'document-operation')).toEqual(expect.objectContaining({
        expiresAtEpoch: expect.any(Number),
    }));
    currentTime =
        new Date('2026-07-19T01:00:00.000Z');
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 2,
            clientId: 'editor-1',
            operations: [{
                    type: 'update-block',
                    operationId: 'operation-2',
                    blockId: 'block-a',
                    block: {
                        id: 'block-a',
                        type: 'paragraph',
                        text: 'edited later',
                    },
                }],
        },
    });
    expect(memory.items()
        .filter(({ entryType }) => entryType ===
        'document-version-snapshot')
        .map(({ version }) => version.revision)
        .sort()).toEqual([1, 3]);
    const restored = await client.restoreVersion({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        versionId: `${created.id}:2`,
        expectedRevision: 3,
        validateRelationTargets: async () => undefined,
    });
    expect(restored).toMatchObject({
        revision: 4,
        blocks: [{
                id: 'block-a',
                text: 'edited',
            }],
    });
});
test('pins a named version beyond retention and returns its read-only snapshot', async () => {
    const memory = createMemoryDocumentClient();
    let currentTime = new Date('2026-07-18T00:00:00.000Z');
    const client = createClient(memory, () => currentTime);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Design spec',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'v1 body' }],
    });
    currentTime = new Date('2026-07-18T00:10:00.000Z');
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'editor-1',
            operations: [{
                    type: 'update-block',
                    operationId: 'operation-1',
                    blockId: 'block-a',
                    block: { id: 'block-a', type: 'paragraph', text: 'v1.0 approved body' },
                }],
        },
    });
    currentTime = new Date('2026-07-18T00:20:00.000Z');
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 2,
            clientId: 'editor-1',
            operations: [{
                    type: 'update-block',
                    operationId: 'operation-2',
                    blockId: 'block-a',
                    block: { id: 'block-a', type: 'paragraph', text: 'draft after approval' },
                }],
        },
    });
    await expect(client.pinVersion({
        workspaceId: 'workspace-1',
        documentId: created.id,
        versionId: `${created.id}:2`,
        name: 'v1.0',
        access: { memberKey: 'viewer@example.com', workspaceRole: 'guest' },
    })).rejects.toMatchObject({ status: 403 });
    const pinned = await client.pinVersion({
        workspaceId: 'workspace-1',
        documentId: created.id,
        versionId: `${created.id}:2`,
        name: 'v1.0 承認版',
        access: ownerAccess,
    });
    expect(pinned).toMatchObject({
        id: `${created.id}:2`,
        revision: 2,
        name: 'v1.0 承認版',
        pinnedAt: '2026-07-18T00:20:00.000Z',
        pinnedByUserId: 'owner@example.com',
    });
    const pinnedRows = memory.items().filter((item) => typeof item.recordKey === 'string' &&
        item.recordKey.endsWith('#000000000002') &&
        (item.entryType === 'document-version' || item.entryType === 'document-version-snapshot'));
    expect(pinnedRows).toHaveLength(2);
    for (const row of pinnedRows)
        expect(row.expiresAtEpoch).toBeUndefined();
    // Simulate DynamoDB TTL deleting every other version row after the retention period.
    currentTime = new Date('2027-03-01T00:00:00.000Z');
    for (const item of memory.items()) {
        if (typeof item.entryType === 'string' &&
            item.entryType.startsWith('document-version') &&
            item.expiresAtEpoch !== undefined) {
            memory.remove(String(item.workspaceId), String(item.recordKey));
        }
    }
    const versions = await client.listVersions({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
    });
    expect(versions.versions.map(({ revision, name }) => ({ revision, name }))).toEqual([
        { revision: 2, name: 'v1.0 承認版' },
    ]);
    const detail = await client.getVersion({
        workspaceId: 'workspace-1',
        documentId: created.id,
        versionId: `${created.id}:2`,
        access: ownerAccess,
    });
    expect(detail.version.name).toBe('v1.0 承認版');
    expect(detail.document).toMatchObject({
        id: created.id,
        revision: 2,
        blocks: [{ id: 'block-a', text: 'v1.0 approved body' }],
        capabilities: { canView: false, canEdit: false },
    });
    await expect(client.getVersion({
        workspaceId: 'workspace-1',
        documentId: created.id,
        versionId: `${created.id}:1`,
        access: ownerAccess,
    })).rejects.toMatchObject({ status: 404, code: 'DocumentVersionNotFound' });
    await expect(client.pinVersion({
        workspaceId: 'workspace-1',
        documentId: created.id,
        versionId: `${created.id}:1`,
        name: 'too late',
        access: ownerAccess,
    })).rejects.toMatchObject({ status: 404, code: 'DocumentVersionNotFound' });
});
test('replays a retried version pin without overwriting a later rename', async () => {
    const memory = createMemoryDocumentClient();
    let currentTime = new Date('2026-07-18T00:00:00.000Z');
    const client = createClient(memory, () => currentTime);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Design spec',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'v1 body' }],
    });
    const versionId = `${created.id}:1`;
    const pin = (name, idempotencyKey) => client.pinVersion({
        workspaceId: 'workspace-1',
        documentId: created.id,
        versionId,
        name,
        idempotencyKey,
        access: ownerAccess,
    });
    const first = await pin('Draft A', 'pin-a');
    currentTime = new Date('2026-07-18T00:05:00.000Z');
    await pin('Renamed B', 'pin-b');
    currentTime = new Date('2026-07-18T00:10:00.000Z');
    // The response of A was lost and the client retries it after B.
    await expect(pin('Draft A', 'pin-a')).resolves.toMatchObject({
        name: 'Draft A',
        pinnedAt: first.pinnedAt,
    });
    await expect(pin('Another name', 'pin-a')).rejects.toMatchObject({
        status: 409,
        code: 'IdempotencyKeyReused',
    });
    const versions = await client.listVersions({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
    });
    expect(versions.versions.find(({ id }) => id === versionId)).toMatchObject({
        name: 'Renamed B',
        pinnedAt: '2026-07-18T00:05:00.000Z',
    });
});
test('binds a version approval request to the edit permission and the pinned version', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory, () => new Date('2026-07-18T00:00:00.000Z'));
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Design spec',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'v1 body' }],
    });
    const versionId = `${created.id}:1`;
    const prepare = (access) => client.prepareVersionApprovalTransactWrite({
        workspaceId: 'workspace-1',
        documentId: created.id,
        versionId,
        access,
    });
    await expect(prepare(ownerAccess)).rejects.toMatchObject({
        status: 409,
        code: 'DocumentVersionNotPinned',
    });
    await client.pinVersion({
        workspaceId: 'workspace-1',
        documentId: created.id,
        versionId,
        name: 'v1.0',
        access: ownerAccess,
    });
    await expect(prepare({ memberKey: 'viewer@example.com', workspaceRole: 'guest' }))
        .rejects.toMatchObject({ status: 403 });
    const { conditionChecks } = await prepare(ownerAccess);
    expect(conditionChecks[0]?.ConditionCheck).toMatchObject({
        TableName: 'documents-table',
        Key: { workspaceId: 'workspace-1', recordKey: expect.stringContaining('VERSION#') },
        ConditionExpression: 'attribute_exists(#version.#name)',
    });
    // The Document row read for the edit permission is fenced as well.
    expect(conditionChecks.slice(1).map((check) => check.ConditionCheck?.Key)).toContainEqual(expect.objectContaining({ workspaceId: 'workspace-1', recordKey: expect.stringContaining(created.id) }));
});
test('reconstructs retained version deltas across paginated Query results', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Paginated versions',
        blocks: [{
                id: 'block-a',
                type: 'paragraph',
                text: 'revision 1',
            }],
    });
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'editor-1',
            operations: [{
                    type: 'update-block',
                    operationId: 'operation-1',
                    blockId: 'block-a',
                    block: {
                        id: 'block-a',
                        type: 'paragraph',
                        text: 'revision 2',
                    },
                }],
        },
    });
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 2,
            clientId: 'editor-1',
            operations: [{
                    type: 'update-block',
                    operationId: 'operation-2',
                    blockId: 'block-a',
                    block: {
                        id: 'block-a',
                        type: 'paragraph',
                        text: 'revision 3',
                    },
                }],
        },
    });
    memory.setQueryPageSize(1);
    const restored = await client.restoreVersion({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        versionId: `${created.id}:3`,
        expectedRevision: 3,
        validateRelationTargets: async () => undefined,
    });
    expect(restored).toMatchObject({
        revision: 4,
        blocks: [{
                id: 'block-a',
                text: 'revision 3',
            }],
    });
});
test('rejects a version ID that does not name a stored revision', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Version lookup',
        blocks: [{
                id: 'block-a',
                type: 'paragraph',
                text: 'revision 1',
            }],
    });
    for (const versionId of ['random-version-id', `${created.id}:2`]) {
        await expect(client.restoreVersion({
            workspaceId: 'workspace-1',
            documentId: created.id,
            access: ownerAccess,
            versionId,
            expectedRevision: 1,
            validateRelationTargets: async () => undefined,
        })).rejects.toMatchObject({
            status: 404,
            code: 'DocumentVersionNotFound',
        });
    }
});
test('revalidates relation and Whiteboard Work Item targets before restoring a snapshot', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const relationTarget = {
        kind: 'project',
        projectId: 'project-1',
    };
    const workItemTarget = {
        kind: 'work-item',
        workItemId: 'team/team-a/issue/work-item-1',
    };
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'whiteboard',
        scope: { type: 'workspace' },
        title: 'Restore targets',
        relations: [{
                id: 'relation-project',
                source: { kind: 'document' },
                target: relationTarget,
                createdByUserId: ownerAccess.memberKey,
                createdAt: '2026-07-18T00:00:00.000Z',
            }],
        whiteboard: {
            objects: [{
                    id: 'card-1',
                    type: 'work-item',
                    workItemId: workItemTarget.workItemId,
                    bounds: {
                        x: 0,
                        y: 0,
                        width: 200,
                        height: 100,
                    },
                    zIndex: 1,
                }],
            connectors: [],
            frames: [],
        },
    });
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'editor-1',
            operations: [
                {
                    type: 'delete-object',
                    operationId: 'delete-card',
                    objectId: 'card-1',
                },
                {
                    type: 'delete-relation',
                    operationId: 'delete-project-relation',
                    relationId: 'relation-project',
                },
            ],
        },
    });
    await expect(client.restoreVersion({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        versionId: `${created.id}:1`,
        expectedRevision: 2,
        validateRelationTargets: async () => {
            throw new Error('target access denied');
        },
    })).rejects.toThrow('target access denied');
    expect(await client.get({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
    })).toMatchObject({
        revision: 2,
        relations: [],
        whiteboard: { objects: [] },
    });
    const validatedTargets = [];
    await client.restoreVersion({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        versionId: `${created.id}:1`,
        expectedRevision: 2,
        validateRelationTargets: async (targets) => {
            validatedTargets.push(...targets);
        },
    });
    expect(validatedTargets).toEqual([
        relationTarget,
        workItemTarget,
    ]);
});
test('records restore deletions as tombstones against stale element edits', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Restore conflict',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'original' }],
    });
    const relation = {
        id: 'relation-added',
        source: { kind: 'document' },
        target: { kind: 'goal', goalId: 'goal-1' },
        createdByUserId: ownerAccess.memberKey,
        createdAt: '2026-07-18T00:00:00.000Z',
    };
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'editor-a',
            operations: [{
                    operationId: 'add-relation',
                    relation,
                    type: 'upsert-relation',
                }],
        },
    });
    await client.restoreVersion({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        versionId: `${created.id}:1`,
        expectedRevision: 2,
        validateRelationTargets: async () => undefined,
    });
    await expect(client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 2,
            clientId: 'editor-a',
            operations: [{
                    operationId: 'stale-relation-retry',
                    relation,
                    type: 'upsert-relation',
                }],
        },
    })).rejects.toMatchObject({
        code: 'DocumentOperationConflict',
        details: {
            conflicts: [
                expect.objectContaining({
                    elementId: relation.id,
                    elementType: 'relation',
                    updatedRevision: 3,
                }),
            ],
        },
        status: 409,
    });
});
test('restores an explicitly managed child without requiring private parent access', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const bobAccess = {
        memberKey: 'bob@example.com',
        workspaceRole: 'member',
    };
    const aliceAccess = {
        memberKey: 'alice@example.com',
        workspaceRole: 'member',
    };
    const parent = await client.create({
        workspaceId: 'workspace-1',
        access: bobAccess,
        kind: 'folder',
        scope: { type: 'workspace' },
        title: 'Bob private folder',
        permission: { mode: 'private', memberGrants: [] },
    });
    const child = await client.create({
        workspaceId: 'workspace-1',
        access: bobAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        parentId: parent.id,
        title: 'Alice managed child',
        permission: {
            mode: 'inherit',
            memberGrants: [{
                    memberKey: aliceAccess.memberKey,
                    role: 'manager',
                }],
        },
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'original' }],
    });
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: aliceAccess,
        input: {
            baseRevision: 1,
            clientId: 'alice-editor',
            operations: [{
                    block: {
                        id: 'block-a',
                        type: 'paragraph',
                        text: 'changed',
                    },
                    blockId: 'block-a',
                    operationId: 'alice-change',
                    type: 'update-block',
                }],
        },
    });
    const restoredVersion = await client.restoreVersion({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: aliceAccess,
        versionId: `${child.id}:1`,
        expectedRevision: 2,
        validateRelationTargets: async () => undefined,
    });
    expect(restoredVersion.revision).toBe(3);
    const archived = await client.archive({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: aliceAccess,
        expectedRevision: 3,
    });
    const restoredArchive = await client.restoreArchived({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: aliceAccess,
        expectedRevision: archived.revision,
    });
    expect(restoredArchive.archivedAt).toBeUndefined();
    expect(restoredArchive.parentId).toBe(parent.id);
});
test('reuses deterministic cloned block IDs when template instantiation is retried', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const template = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'template',
        scope: { type: 'workspace' },
        title: 'Launch brief',
        permission: {
            mode: 'private',
            memberGrants: [{
                    memberKey: 'template-viewer@example.com',
                    role: 'viewer',
                }],
        },
        blocks: [{
                id: 'source-heading',
                level: 1,
                text: 'Launch',
                type: 'heading',
            }],
    });
    const input = {
        workspaceId: 'workspace-1',
        templateId: template.id,
        access: ownerAccess,
        scope: { type: 'workspace' },
        permission: {
            mode: 'private',
            memberGrants: [{
                    memberKey: 'page-viewer@example.com',
                    role: 'viewer',
                }],
        },
        idempotencyKey: 'instantiate-template-request-1',
    };
    const created = await client.instantiateTemplate(input);
    await client.update({
        workspaceId: 'workspace-1',
        documentId: template.id,
        access: ownerAccess,
        expectedRevision: 1,
        title: 'Changed launch brief',
    });
    const retried = await client.instantiateTemplate(input);
    expect(retried).toEqual(created);
    expect(created.kind).toBe('page');
    expect(created.permission).toEqual({
        mode: 'private',
        memberGrants: [
            {
                memberKey: 'page-viewer@example.com',
                role: 'viewer',
            },
            {
                memberKey: ownerAccess.memberKey,
                role: 'manager',
            },
        ],
    });
    expect(created.kind === 'page' ? created.blocks[0]?.id : undefined).toMatch(/^block_[a-f0-9]{32}$/u);
    expect(memory.items().filter(({ entryType }) => entryType === 'document')).toHaveLength(2);
    await expect(client.instantiateTemplate({
        ...input,
        permission: {
            mode: 'inherit',
            memberGrants: [],
        },
    })).rejects.toMatchObject({
        code: 'DocumentCreateIdempotencyConflict',
        status: 409,
    });
});
test('does not reveal an idempotent create result after the actor loses private access', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const aliceAccess = {
        memberKey: 'alice@example.com',
        workspaceRole: 'member',
    };
    const bobAccess = {
        memberKey: 'bob@example.com',
        workspaceRole: 'member',
    };
    const input = {
        workspaceId: 'workspace-1',
        access: aliceAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Private retry',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'secret' }],
        permission: {
            mode: 'private',
            memberGrants: [{
                    memberKey: bobAccess.memberKey,
                    role: 'manager',
                }],
        },
        idempotencyKey: 'private-create-request-1',
    };
    const created = await client.create(input);
    await client.update({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: bobAccess,
        expectedRevision: 1,
        permission: {
            mode: 'private',
            memberGrants: [{
                    memberKey: bobAccess.memberKey,
                    role: 'manager',
                }],
        },
    });
    await expect(client.create(input)).rejects.toMatchObject({
        code: 'DocumentViewDenied',
        status: 403,
    });
});
test('allows an editor to restore content without rolling back current ACL metadata', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Original title',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'original content' }],
    });
    const current = await client.update({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        expectedRevision: 1,
        title: 'Current title',
        permission: {
            mode: 'private',
            memberGrants: [{ memberKey: 'editor@example.com', role: 'editor' }],
        },
    });
    const currentPermission = structuredClone(current.permission);
    const restored = await client.restoreVersion({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: {
            memberKey: 'editor@example.com',
            workspaceRole: 'member',
        },
        versionId: `${created.id}:1`,
        expectedRevision: 2,
        validateRelationTargets: async () => undefined,
    });
    expect(restored.title).toBe('Original title');
    expect(restored.permission).toEqual({
        mode: 'private',
        memberGrants: [],
    });
    expect(restored.capabilities.canEdit).toBeTrue();
    const storedDocument = memory.items().find(({ entryType }) => entryType === 'document')?.document;
    expect(storedDocument.permission).toEqual(currentPermission);
    expect(storedDocument.permission).not.toEqual(created.permission);
});
test('redacts member grants after ACL evaluation while preserving manager visibility', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Private ACL',
        permission: {
            mode: 'private',
            memberGrants: [
                { memberKey: 'viewer@example.com', role: 'viewer' },
                { memberKey: 'guest@example.com', role: 'viewer' },
                { memberKey: 'editor@example.com', role: 'editor' },
                { memberKey: 'manager@example.com', role: 'manager' },
            ],
        },
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'private' }],
    });
    const viewer = await client.get({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: {
            memberKey: 'viewer@example.com',
            workspaceRole: 'member',
        },
    });
    const guest = await client.get({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: {
            memberKey: 'guest@example.com',
            workspaceRole: 'guest',
        },
    });
    const editor = await client.get({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: {
            memberKey: 'editor@example.com',
            workspaceRole: 'member',
        },
    });
    const manager = await client.get({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: {
            memberKey: 'manager@example.com',
            workspaceRole: 'member',
        },
    });
    expect(manager.capabilities.canManagePermissions).toBeTrue();
    expect(manager.permission).toEqual(created.permission);
    expect(viewer.capabilities).toMatchObject({
        canView: true,
        canEdit: false,
        canManagePermissions: false,
    });
    expect(guest.capabilities).toMatchObject({
        canView: true,
        canEdit: false,
        canComment: false,
        canManagePermissions: false,
    });
    expect(editor.capabilities).toMatchObject({
        canView: true,
        canEdit: true,
        canManagePermissions: false,
    });
    for (const document of [viewer, guest, editor]) {
        expect(document.permission).toEqual({
            mode: 'private',
            memberGrants: [],
        });
    }
});
test('counts only active children visible to the current viewer in detail and tree projections', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const root = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'folder',
        scope: { type: 'workspace' },
        title: 'Root',
    });
    const visible = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        parentId: root.id,
        title: 'Visible child',
        blocks: [],
    });
    const hidden = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        parentId: root.id,
        title: 'Hidden child',
        permission: { mode: 'private', memberGrants: [] },
        blocks: [],
    });
    const viewerAccess = {
        memberKey: 'member@example.com',
        workspaceRole: 'member',
    };
    const detail = await client.get({
        workspaceId: 'workspace-1',
        documentId: root.id,
        access: viewerAccess,
    });
    const tree = await client.list({
        workspaceId: 'workspace-1',
        access: viewerAccess,
    });
    const managerDetail = await client.get({
        workspaceId: 'workspace-1',
        documentId: root.id,
        access: ownerAccess,
    });
    expect(detail).toMatchObject({ id: root.id, childCount: 1 });
    expect(tree.nodes.find(({ id }) => id === root.id)).toMatchObject({
        childCount: 1,
    });
    expect(tree.nodes.map(({ id }) => id)).toContain(visible.id);
    expect(tree.nodes.map(({ id }) => id)).not.toContain(hidden.id);
    expect(managerDetail).toMatchObject({ id: root.id, childCount: 2 });
});
test('rejects a parent update that would create a folder cycle', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const root = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'folder',
        scope: { type: 'workspace' },
        title: 'Root',
    });
    const child = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'folder',
        scope: { type: 'workspace' },
        parentId: root.id,
        title: 'Child',
    });
    await expect(client.update({
        workspaceId: 'workspace-1',
        documentId: root.id,
        access: ownerAccess,
        expectedRevision: 1,
        parentId: child.id,
    })).rejects.toMatchObject({
        code: 'DocumentTreeCycle',
        status: 409,
    });
});
test('serializes reciprocal folder moves so concurrent validation cannot create a cycle', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const first = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'folder',
        scope: { type: 'workspace' },
        title: 'First',
    });
    const second = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'folder',
        scope: { type: 'workspace' },
        title: 'Second',
    });
    const results = await Promise.allSettled([
        client.update({
            workspaceId: 'workspace-1',
            documentId: first.id,
            access: ownerAccess,
            expectedRevision: 1,
            parentId: second.id,
        }),
        client.update({
            workspaceId: 'workspace-1',
            documentId: second.id,
            access: ownerAccess,
            expectedRevision: 1,
            parentId: first.id,
        }),
    ]);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(({ status }) => status === 'rejected')).toHaveLength(1);
    const latestFirst = await client.get({
        workspaceId: 'workspace-1',
        documentId: first.id,
        access: ownerAccess,
    });
    const latestSecond = await client.get({
        workspaceId: 'workspace-1',
        documentId: second.id,
        access: ownerAccess,
    });
    expect(latestFirst.parentId === second.id &&
        latestSecond.parentId === first.id).toBeFalse();
    expect(memory.items()).toContainEqual(expect.objectContaining({
        entryType: 'document-tree-revision',
        revision: 1,
    }));
});
test('serializes child creation against a concurrent parent scope change', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const access = {
        ...ownerAccess,
        projectRoles: { 'project-1': 'manager' },
    };
    const folder = await client.create({
        workspaceId: 'workspace-1',
        access,
        kind: 'folder',
        scope: { type: 'workspace' },
        title: 'Scope race',
    });
    const results = await Promise.allSettled([
        client.update({
            workspaceId: 'workspace-1',
            documentId: folder.id,
            access,
            expectedRevision: 1,
            scope: { type: 'project', projectId: 'project-1' },
        }),
        client.create({
            workspaceId: 'workspace-1',
            access,
            kind: 'page',
            scope: { type: 'workspace' },
            parentId: folder.id,
            title: 'Concurrent child',
            blocks: [],
        }),
    ]);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(({ status }) => status === 'rejected')).toHaveLength(1);
    const currentRows = memory.items().filter(({ entryType }) => entryType === 'document');
    const storedFolder = currentRows.find(({ documentId }) => documentId === folder.id)?.document;
    const storedChild = currentRows
        .map(({ document }) => document)
        .find(({ parentId }) => parentId === folder.id);
    if (storedChild !== undefined) {
        expect(storedChild.scope).toEqual(storedFolder.scope);
    }
});
test('requires destination scope manager access for scope and tree moves', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const projectManager = {
        memberKey: 'manager@example.com',
        workspaceRole: 'member',
        projectRoles: {
            'project-1': 'manager',
            'project-2': 'viewer',
        },
    };
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: projectManager,
        kind: 'page',
        scope: { type: 'project', projectId: 'project-1' },
        title: 'Project document',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'content' }],
    });
    await expect(client.update({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: projectManager,
        expectedRevision: 1,
        scope: { type: 'workspace' },
    })).rejects.toMatchObject({
        code: 'DocumentDestinationScopeDenied',
        status: 403,
    });
    await expect(client.update({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: projectManager,
        expectedRevision: 1,
        scope: { type: 'project', projectId: 'project-2' },
    })).rejects.toMatchObject({
        code: 'DocumentDestinationScopeDenied',
        status: 403,
    });
});
test('hides an archived folder subtree from active and includeArchived detail reads until restore', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const folder = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'folder',
        scope: { type: 'workspace' },
        title: 'Folder',
    });
    const child = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        parentId: folder.id,
        title: 'Child',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'content' }],
    });
    const archived = await client.archive({
        workspaceId: 'workspace-1',
        documentId: folder.id,
        access: ownerAccess,
        expectedRevision: 1,
    });
    await expect(client.get({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: ownerAccess,
    })).rejects.toMatchObject({ code: 'DocumentNotFound', status: 404 });
    await expect(client.get({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: ownerAccess,
        includeArchived: true,
    })).rejects.toMatchObject({ code: 'DocumentNotFound', status: 404 });
    expect((await client.list({
        workspaceId: 'workspace-1',
        access: ownerAccess,
    })).nodes).toEqual([]);
    await client.restoreArchived({
        workspaceId: 'workspace-1',
        documentId: folder.id,
        access: ownerAccess,
        expectedRevision: archived.revision,
    });
    expect(await client.get({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: ownerAccess,
    })).toMatchObject({ id: child.id, title: 'Child' });
});
test('checks the checklist items and notes turned into a completed Work Item', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const workItemId = 'team/team-a/issue/work-item-1';
    const page = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Minutes',
        blocks: [{
                id: 'actions',
                type: 'checklist',
                items: [
                    { id: 'linked', text: 'Send the estimate', checked: false },
                    { id: 'other', text: 'Book the room', checked: false },
                ],
            }],
    });
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: page.id,
        access: ownerAccess,
        input: {
            baseRevision: page.revision,
            clientId: 'editor-1',
            operations: [
                {
                    type: 'upsert-relation',
                    operationId: 'link-item',
                    relation: {
                        id: 'checklist-item:actions:linked',
                        source: { kind: 'block', blockId: 'actions' },
                        target: { kind: 'work-item', workItemId },
                        createdAt: '2026-07-18T00:00:00.000Z',
                        createdByUserId: 'owner@example.com',
                    },
                },
                {
                    type: 'upsert-relation',
                    operationId: 'plain-link',
                    relation: {
                        id: 'plain-link',
                        source: { kind: 'block', blockId: 'actions' },
                        target: { kind: 'work-item', workItemId: 'team/team-a/issue/work-item-2' },
                        createdAt: '2026-07-18T00:00:00.000Z',
                        createdByUserId: 'owner@example.com',
                    },
                },
            ],
        },
    });
    const whiteboard = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'whiteboard',
        scope: { type: 'workspace' },
        title: 'Retro',
        whiteboard: {
            objects: [{
                    id: 'note-1',
                    type: 'note',
                    text: 'Fix the flaky test',
                    bounds: { x: 0, y: 0, width: 200, height: 100 },
                    zIndex: 1,
                }],
            connectors: [],
            frames: [],
        },
    });
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: whiteboard.id,
        access: ownerAccess,
        input: {
            baseRevision: whiteboard.revision,
            clientId: 'editor-1',
            operations: [{
                    type: 'upsert-relation',
                    operationId: 'link-note',
                    relation: {
                        id: 'whiteboard-note:note-1',
                        source: { kind: 'whiteboard-object', objectId: 'note-1' },
                        target: { kind: 'work-item', workItemId },
                        createdAt: '2026-07-18T00:00:00.000Z',
                        createdByUserId: 'owner@example.com',
                    },
                }],
        },
    });
    const reflected = await client.reflectWorkItemCompletion({
        workspaceId: 'workspace-1',
        workItemId,
        eventId: 'event-1',
        actorId: 'system:work-item-completion',
    });
    expect(reflected.updatedDocumentIds.toSorted()).toEqual([page.id, whiteboard.id].toSorted());
    const updatedPage = await client.get({ workspaceId: 'workspace-1', documentId: page.id, access: ownerAccess });
    expect(updatedPage).toMatchObject({
        revision: page.revision + 2,
        updatedByUserId: 'system:work-item-completion',
        blocks: [{
                id: 'actions',
                items: [
                    { id: 'linked', checked: true },
                    { id: 'other', checked: false },
                ],
            }],
    });
    const updatedWhiteboard = await client.get({ workspaceId: 'workspace-1', documentId: whiteboard.id, access: ownerAccess });
    expect(updatedWhiteboard).toMatchObject({
        whiteboard: { objects: [{ id: 'note-1', done: true }] },
    });
    expect(await client.reflectWorkItemCompletion({
        workspaceId: 'workspace-1',
        workItemId,
        eventId: 'event-1',
        actorId: 'system:work-item-completion',
    })).toEqual({ updatedDocumentIds: [] });
    expect(await client.reflectWorkItemCompletion({
        workspaceId: 'workspace-1',
        workItemId: 'team/team-a/issue/work-item-2',
        eventId: 'event-2',
        actorId: 'system:work-item-completion',
    })).toEqual({ updatedDocumentIds: [] });
});
test('keeps an edit made after a completion when the same event is retried', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const workItemId = 'team/team-a/issue/work-item-1';
    const page = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Minutes',
        blocks: [{
                id: 'actions',
                type: 'checklist',
                items: [{ id: 'linked', text: 'Send the estimate', checked: false }],
            }],
    });
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: page.id,
        access: ownerAccess,
        input: {
            baseRevision: page.revision,
            clientId: 'editor-1',
            operations: [{
                    type: 'upsert-relation',
                    operationId: 'link-item',
                    relation: {
                        id: 'checklist-item:actions:linked',
                        source: { kind: 'block', blockId: 'actions' },
                        target: { kind: 'work-item', workItemId },
                        createdAt: '2026-07-18T00:00:00.000Z',
                        createdByUserId: 'owner@example.com',
                    },
                }],
        },
    });
    const completion = {
        workspaceId: 'workspace-1',
        workItemId,
        eventId: `event-${'e'.repeat(48)}`,
        actorId: 'system:work-item-completion',
    };
    expect(await client.reflectWorkItemCompletion(completion))
        .toEqual({ updatedDocumentIds: [page.id] });
    const completed = await client.get({ workspaceId: 'workspace-1', documentId: page.id, access: ownerAccess });
    if (completed.kind !== 'page')
        throw new Error('Expected a page.');
    const checklist = completed.blocks[0];
    if (checklist?.type !== 'checklist')
        throw new Error('Expected a checklist.');
    const reopened = await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: page.id,
        access: ownerAccess,
        input: {
            baseRevision: completed.revision,
            clientId: 'editor-1',
            operations: [{
                    type: 'update-block',
                    operationId: 'uncheck-item',
                    blockId: 'actions',
                    block: { ...checklist, items: checklist.items.map((item) => ({ ...item, checked: false })) },
                }],
        },
    });
    // The stream retries the same event: the editor's uncheck stays.
    expect(await client.reflectWorkItemCompletion(completion))
        .toEqual({ updatedDocumentIds: [] });
    const afterRetry = await client.get({ workspaceId: 'workspace-1', documentId: page.id, access: ownerAccess });
    expect(afterRetry.revision).toBe(reopened.revision);
    // A later completion of the same Work Item is a new event and applies.
    expect(await client.reflectWorkItemCompletion({ ...completion, eventId: 'event-2' }))
        .toEqual({ updatedDocumentIds: [page.id] });
});
test('remembers an already-done note when the same completion event is retried', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const workItemId = 'team/team-a/issue/work-item-1';
    const note = {
        id: 'note-1',
        type: 'note',
        text: 'Fix the flaky test',
        done: true,
        bounds: { x: 0, y: 0, width: 200, height: 100 },
        zIndex: 1,
    };
    const whiteboard = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'whiteboard',
        scope: { type: 'workspace' },
        title: 'Retro',
        whiteboard: { objects: [note], connectors: [], frames: [] },
    });
    const linked = await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: whiteboard.id,
        access: ownerAccess,
        input: {
            baseRevision: whiteboard.revision,
            clientId: 'editor-1',
            operations: [{
                    type: 'upsert-relation',
                    operationId: 'link-note',
                    relation: {
                        id: 'whiteboard-note:note-1',
                        source: { kind: 'whiteboard-object', objectId: 'note-1' },
                        target: { kind: 'work-item', workItemId },
                        createdAt: '2026-07-18T00:00:00.000Z',
                        createdByUserId: 'owner@example.com',
                    },
                }],
        },
    });
    const completion = {
        workspaceId: 'workspace-1',
        workItemId,
        eventId: 'event-1',
        actorId: 'system:work-item-completion',
    };
    // The note is already done, so the first attempt changes nothing.
    expect(await client.reflectWorkItemCompletion(completion))
        .toEqual({ updatedDocumentIds: [] });
    const reopened = await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: whiteboard.id,
        access: ownerAccess,
        input: {
            baseRevision: linked.revision,
            clientId: 'editor-1',
            operations: [{
                    type: 'update-object',
                    operationId: 'reopen-note',
                    objectId: 'note-1',
                    object: { ...note, done: false },
                }],
        },
    });
    expect(await client.reflectWorkItemCompletion(completion))
        .toEqual({ updatedDocumentIds: [] });
    const afterRetry = await client.get({ workspaceId: 'workspace-1', documentId: whiteboard.id, access: ownerAccess });
    expect(afterRetry.revision).toBe(reopened.revision);
    expect(await client.reflectWorkItemCompletion({ ...completion, eventId: 'event-2' }))
        .toEqual({ updatedDocumentIds: [whiteboard.id] });
});
test('checks only the items the first attempt planned when a retry rewrites the block', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const workItemId = 'team/team-a/issue/work-item-1';
    const page = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Minutes',
        blocks: [{
                id: 'actions',
                type: 'checklist',
                items: [
                    { id: 'open', text: 'Send the estimate', checked: false },
                    { id: 'done', text: 'Book the room', checked: true },
                ],
            }],
    });
    const linked = await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: page.id,
        access: ownerAccess,
        input: {
            baseRevision: page.revision,
            clientId: 'editor-1',
            operations: ['open', 'done'].map((itemId) => ({
                type: 'upsert-relation',
                operationId: `link-${itemId}`,
                relation: {
                    id: `checklist-item:actions:${itemId}`,
                    source: { kind: 'block', blockId: 'actions' },
                    target: { kind: 'work-item', workItemId },
                    createdAt: '2026-07-18T00:00:00.000Z',
                    createdByUserId: 'owner@example.com',
                },
            })),
        },
    });
    const completion = {
        workspaceId: 'workspace-1',
        workItemId,
        eventId: 'event-1',
        actorId: 'system:work-item-completion',
    };
    expect(await client.reflectWorkItemCompletion(completion))
        .toEqual({ updatedDocumentIds: [page.id] });
    // Model a first attempt that recorded its scope but whose block change
    // has no receipt, so the retry plans the block again.
    for (const receipt of memory.items().filter((item) => item.entryType === 'document-operation' &&
        typeof item.operationId === 'string' &&
        item.operationId.startsWith('work-item-completion:'))) {
        memory.remove(String(receipt.workspaceId), String(receipt.recordKey));
    }
    const completed = await client.get({ workspaceId: 'workspace-1', documentId: page.id, access: ownerAccess });
    if (completed.kind !== 'page')
        throw new Error('Expected a page.');
    const checklist = completed.blocks[0];
    if (checklist?.type !== 'checklist')
        throw new Error('Expected a checklist.');
    expect(completed.revision).toBe(linked.revision + 1);
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: page.id,
        access: ownerAccess,
        input: {
            baseRevision: completed.revision,
            clientId: 'editor-1',
            operations: [{
                    type: 'update-block',
                    operationId: 'uncheck-all',
                    blockId: 'actions',
                    block: { ...checklist, items: checklist.items.map((item) => ({ ...item, checked: false })) },
                }],
        },
    });
    expect(await client.reflectWorkItemCompletion(completion))
        .toEqual({ updatedDocumentIds: [page.id] });
    const afterRetry = await client.get({ workspaceId: 'workspace-1', documentId: page.id, access: ownerAccess });
    if (afterRetry.kind !== 'page')
        throw new Error('Expected a page.');
    expect(afterRetry.blocks[0]).toMatchObject({
        items: [
            { id: 'open', checked: true },
            // Already checked at the first attempt, then unchecked by the editor.
            { id: 'done', checked: false },
        ],
    });
});
test('fails a completion whose stored scope is damaged', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const workItemId = 'team/team-a/issue/work-item-1';
    const whiteboard = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'whiteboard',
        scope: { type: 'workspace' },
        title: 'Retro',
        whiteboard: {
            objects: [{
                    id: 'note-1',
                    type: 'note',
                    text: 'Fix the flaky test',
                    done: true,
                    bounds: { x: 0, y: 0, width: 200, height: 100 },
                    zIndex: 1,
                }],
            connectors: [],
            frames: [],
        },
    });
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: whiteboard.id,
        access: ownerAccess,
        input: {
            baseRevision: whiteboard.revision,
            clientId: 'editor-1',
            operations: [{
                    type: 'upsert-relation',
                    operationId: 'link-note',
                    relation: {
                        id: 'whiteboard-note:note-1',
                        source: { kind: 'whiteboard-object', objectId: 'note-1' },
                        target: { kind: 'work-item', workItemId },
                        createdAt: '2026-07-18T00:00:00.000Z',
                        createdByUserId: 'owner@example.com',
                    },
                }],
        },
    });
    const completion = {
        workspaceId: 'workspace-1',
        workItemId,
        eventId: 'event-1',
        actorId: 'system:work-item-completion',
    };
    expect(await client.reflectWorkItemCompletion(completion))
        .toEqual({ updatedDocumentIds: [] });
    const scope = memory.items().find((item) => item.entryType === 'work-item-completion-scope');
    if (scope === undefined)
        throw new Error('Expected a stored completion scope.');
    expect(scope.elementKeys).toEqual([]);
    for (const damaged of [
        { ...scope, elementKeys: ['object:note-1', 7] },
        { ...scope, documentId: 'other-document' },
        { ...scope, workItemId: 'team/team-a/issue/work-item-2' },
    ]) {
        memory.put(damaged);
        await expect(client.reflectWorkItemCompletion(completion)).rejects.toMatchObject({
            status: 503,
            code: 'InvalidStoredDocumentData',
        });
    }
});
test('completes more linked notes than one operation batch holds', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const workItemId = 'team/team-a/issue/work-item-1';
    const noteIds = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'];
    const whiteboard = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'whiteboard',
        scope: { type: 'workspace' },
        title: 'Retro',
        whiteboard: {
            objects: noteIds.map((id, index) => ({
                id,
                type: 'note',
                text: `Note ${id}`,
                bounds: { x: index * 220, y: 0, width: 200, height: 100 },
                zIndex: index + 1,
            })),
            connectors: [],
            frames: [],
        },
    });
    let linkedRevision = whiteboard.revision;
    for (const batch of [noteIds.slice(0, 4), noteIds.slice(4)]) {
        const applied = await client.applyOperations({
            workspaceId: 'workspace-1',
            documentId: whiteboard.id,
            access: ownerAccess,
            input: {
                baseRevision: linkedRevision,
                clientId: 'editor-1',
                operations: batch.map((objectId) => ({
                    type: 'upsert-relation',
                    operationId: `link-${objectId}`,
                    relation: {
                        id: `whiteboard-note:${objectId}`,
                        source: { kind: 'whiteboard-object', objectId },
                        target: { kind: 'work-item', workItemId },
                        createdAt: '2026-07-18T00:00:00.000Z',
                        createdByUserId: 'owner@example.com',
                    },
                })),
            },
        });
        linkedRevision = applied.revision;
    }
    const reflected = await client.reflectWorkItemCompletion({
        workspaceId: 'workspace-1',
        workItemId,
        eventId: 'event-1',
        actorId: 'system:work-item-completion',
    });
    expect(reflected.updatedDocumentIds).toEqual([whiteboard.id]);
    const updated = await client.get({ workspaceId: 'workspace-1', documentId: whiteboard.id, access: ownerAccess });
    expect(updated.revision).toBe(linkedRevision + 2);
    if (updated.kind !== 'whiteboard')
        throw new Error('Expected a Whiteboard.');
    expect(updated.whiteboard.objects.map((object) => object.type === 'note' && object.done === true))
        .toEqual(noteIds.map(() => true));
});
test('leaves Documents beneath an archived folder unchanged on completion', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const workItemId = 'team/team-a/issue/work-item-1';
    const folder = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'folder',
        scope: { type: 'workspace' },
        title: 'Old meetings',
    });
    const page = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        parentId: folder.id,
        title: 'Minutes',
        blocks: [{
                id: 'actions',
                type: 'checklist',
                items: [{ id: 'linked', text: 'Send the estimate', checked: false }],
            }],
    });
    const linked = await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: page.id,
        access: ownerAccess,
        input: {
            baseRevision: page.revision,
            clientId: 'editor-1',
            operations: [{
                    type: 'upsert-relation',
                    operationId: 'link-item',
                    relation: {
                        id: 'checklist-item:actions:linked',
                        source: { kind: 'block', blockId: 'actions' },
                        target: { kind: 'work-item', workItemId },
                        createdAt: '2026-07-18T00:00:00.000Z',
                        createdByUserId: 'owner@example.com',
                    },
                }],
        },
    });
    await client.archive({
        workspaceId: 'workspace-1',
        documentId: folder.id,
        expectedRevision: folder.revision,
        access: ownerAccess,
    });
    expect(await client.reflectWorkItemCompletion({
        workspaceId: 'workspace-1',
        workItemId,
        eventId: 'event-1',
        actorId: 'system:work-item-completion',
    })).toEqual({ updatedDocumentIds: [] });
    await client.restoreArchived({
        workspaceId: 'workspace-1',
        documentId: folder.id,
        expectedRevision: folder.revision + 1,
        access: ownerAccess,
    });
    const restored = await client.get({ workspaceId: 'workspace-1', documentId: page.id, access: ownerAccess });
    expect(restored.revision).toBe(linked.revision);
    // Once the folder is back, the same completion goes through with the
    // folder's revision checked in the transaction.
    expect(await client.reflectWorkItemCompletion({
        workspaceId: 'workspace-1',
        workItemId,
        eventId: 'event-1',
        actorId: 'system:work-item-completion',
    })).toEqual({ updatedDocumentIds: [page.id] });
});
test('indexes Whiteboard work-item cards as transactional backlinks', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'whiteboard',
        scope: { type: 'workspace' },
        title: 'Work items',
        whiteboard: {
            objects: [{
                    id: 'card-1',
                    type: 'work-item',
                    workItemId: 'team/team-a/issue/work-item-1',
                    bounds: { x: 0, y: 0, width: 200, height: 100 },
                    zIndex: 1,
                }],
            connectors: [],
            frames: [],
        },
    });
    expect(await client.listBacklinks({
        workspaceId: 'workspace-1',
        targetKind: 'work-item',
        targetId: 'team/team-a/issue/work-item-1',
        access: ownerAccess,
    })).toEqual({
        backlinks: [expect.objectContaining({
                documentId: created.id,
                relation: expect.objectContaining({
                    source: { kind: 'whiteboard-object', objectId: 'card-1' },
                    target: {
                        kind: 'work-item',
                        workItemId: 'team/team-a/issue/work-item-1',
                    },
                }),
            })],
        nextCursor: undefined,
    });
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'editor-1',
            operations: [{
                    type: 'update-object',
                    operationId: 'update-card',
                    objectId: 'card-1',
                    object: {
                        id: 'card-1',
                        type: 'work-item',
                        workItemId: 'team/team-a/issue/work-item-2',
                        bounds: { x: 0, y: 0, width: 200, height: 100 },
                        zIndex: 1,
                    },
                }],
        },
    });
    expect(await client.listBacklinks({
        workspaceId: 'workspace-1',
        targetKind: 'work-item',
        targetId: 'team/team-a/issue/work-item-1',
        access: ownerAccess,
    })).toEqual({
        backlinks: [],
        nextCursor: undefined,
    });
    expect(await client.listBacklinks({
        workspaceId: 'workspace-1',
        targetKind: 'work-item',
        targetId: 'team/team-a/issue/work-item-2',
        access: ownerAccess,
    })).toMatchObject({
        backlinks: [expect.objectContaining({
                documentId: created.id,
            })],
    });
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 2,
            clientId: 'editor-1',
            operations: [{
                    type: 'delete-object',
                    operationId: 'delete-card',
                    objectId: 'card-1',
                }],
        },
    });
    expect(await client.listBacklinks({
        workspaceId: 'workspace-1',
        targetKind: 'work-item',
        targetId: 'team/team-a/issue/work-item-2',
        access: ownerAccess,
    })).toEqual({
        backlinks: [],
        nextCursor: undefined,
    });
});
test('coalesces Work Item backlink counts, retains archived links, and tombstones only after unlink', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const workItemId = 'team/team-a/issue/work-item-fenced';
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Fenced backlinks',
        blocks: [],
        relations: [
            createWorkItemRelation('relation-a', workItemId),
            createWorkItemRelation('relation-b', workItemId),
        ],
    });
    expect(findWorkItemBacklinkTargetFence(memory, workItemId)).toMatchObject({
        activeBacklinkCount: 2,
        version: 1,
    });
    const archived = await client.archive({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        expectedRevision: created.revision,
    });
    expect(findWorkItemBacklinkTargetFence(memory, workItemId)).toMatchObject({
        activeBacklinkCount: 2,
        version: 1,
    });
    const restored = await client.restoreArchived({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        expectedRevision: archived.revision,
    });
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: restored.revision,
            clientId: 'editor-1',
            operations: [
                {
                    type: 'delete-relation',
                    operationId: 'unlink-a',
                    relationId: 'relation-a',
                },
                {
                    type: 'delete-relation',
                    operationId: 'unlink-b',
                    relationId: 'relation-b',
                },
            ],
        },
    });
    expect(findWorkItemBacklinkTargetFence(memory, workItemId)).toMatchObject({
        activeBacklinkCount: 0,
        version: 2,
    });
    const deletionFence = await client
        .prepareWorkItemDeletionFenceTransactWrite({
        workspaceId: 'workspace-1',
        workItemId,
    });
    await memory.client.send(new TransactWriteCommand({
        TransactItems: [
            deletionFence.transactWriteItem,
        ],
    }));
    expect(findWorkItemBacklinkTargetFence(memory, workItemId)).toMatchObject({
        activeBacklinkCount: 0,
        version: 3,
        deletedAt: '2026-07-18T00:00:00.000Z',
    });
    await expect(client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Late backlink',
        blocks: [],
        relations: [
            createWorkItemRelation('late-relation', workItemId),
        ],
    })).rejects.toMatchObject({
        status: 409,
        code: 'DocumentRelationTargetDeleted',
    });
});
test('requires a canonical Work Item ID when preparing a deletion fence', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    await expect(client
        .prepareWorkItemDeletionFenceTransactWrite({
        workspaceId: 'workspace-1',
        workItemId: 'issue-1',
    })).rejects.toMatchObject({
        status: 400,
        code: 'InvalidDocumentRelationTarget',
    });
    expect(memory.readKeys()).toEqual([]);
});
test('classifies a deletion tombstone that wins a create fence race for non-idempotent and idempotent creates', async () => {
    for (const idempotencyKey of [
        undefined,
        'idempotent-create-race',
    ]) {
        const memory = createMemoryDocumentClient();
        const client = createClient(memory);
        const workItemId = `team/team-a/issue/create-race-${idempotencyKey ?? 'random'}`;
        const deletionFence = await client
            .prepareWorkItemDeletionFenceTransactWrite({
            workspaceId: 'workspace-1',
            workItemId,
        });
        const tombstone = getPreparedFencePutItem(deletionFence);
        memory.beforeTransaction(() => {
            memory.put(tombstone);
        });
        await expect(client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            title: 'Racing create',
            blocks: [],
            relations: [
                createWorkItemRelation('racing-relation', workItemId),
            ],
            ...(idempotencyKey === undefined
                ? {}
                : { idempotencyKey }),
        })).rejects.toMatchObject({
            status: 409,
            code: 'DocumentRelationTargetDeleted',
        });
        expect(memory.items().filter(({ entryType }) => entryType === 'document')).toEqual([]);
    }
});
test('classifies a deletion tombstone that wins an operation backlink fence race', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const workItemId = 'team/team-a/issue/operation-race';
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Operation race',
        blocks: [],
    });
    const deletionFence = await client
        .prepareWorkItemDeletionFenceTransactWrite({
        workspaceId: 'workspace-1',
        workItemId,
    });
    const tombstone = getPreparedFencePutItem(deletionFence);
    memory.beforeTransaction(() => {
        memory.put(tombstone);
    });
    await expect(client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        input: {
            baseRevision: document.revision,
            clientId: 'editor-1',
            operations: [{
                    type: 'upsert-relation',
                    operationId: 'add-racing-relation',
                    relation: createWorkItemRelation('operation-racing-relation', workItemId),
                }],
        },
    })).rejects.toMatchObject({
        status: 409,
        code: 'DocumentRelationTargetDeleted',
    });
    await expect(client.get({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
    })).resolves.toMatchObject({
        revision: document.revision,
        relations: [],
    });
});
test('classifies a deletion tombstone that wins a version restore backlink fence race', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const workItemId = 'team/team-a/issue/restore-race';
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Restore race',
        blocks: [],
        relations: [
            createWorkItemRelation('restore-racing-relation', workItemId),
        ],
    });
    const unlinked = await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        input: {
            baseRevision: document.revision,
            clientId: 'editor-1',
            operations: [{
                    type: 'delete-relation',
                    operationId: 'unlink-before-restore',
                    relationId: 'restore-racing-relation',
                }],
        },
    });
    const deletionFence = await client
        .prepareWorkItemDeletionFenceTransactWrite({
        workspaceId: 'workspace-1',
        workItemId,
    });
    const tombstone = getPreparedFencePutItem(deletionFence);
    memory.beforeTransaction(() => {
        memory.put(tombstone);
    });
    await expect(client.restoreVersion({
        workspaceId: 'workspace-1',
        documentId: document.id,
        versionId: '1',
        expectedRevision: unlinked.revision,
        access: ownerAccess,
        validateRelationTargets: async () => [],
    })).rejects.toMatchObject({
        status: 409,
        code: 'DocumentRelationTargetDeleted',
    });
    await expect(client.get({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
    })).resolves.toMatchObject({
        revision: unlinked.revision,
        relations: [],
    });
});
test('serializes the first backlink fence against a stale deletion fence and reports the conflict on retry', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const workItemId = 'team/team-a/issue/concurrent-backlink';
    const staleDeletionFence = await client
        .prepareWorkItemDeletionFenceTransactWrite({
        workspaceId: 'workspace-1',
        workItemId,
    });
    await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Concurrent backlink',
        blocks: [],
        relations: [
            createWorkItemRelation('concurrent-relation', workItemId),
        ],
    });
    await expect(memory.client.send(new TransactWriteCommand({
        TransactItems: [
            staleDeletionFence
                .transactWriteItem,
        ],
    }))).rejects.toMatchObject({
        name: 'TransactionCanceledException',
    });
    await expect(client
        .prepareWorkItemDeletionFenceTransactWrite({
        workspaceId: 'workspace-1',
        workItemId,
    })).rejects.toMatchObject({
        status: 409,
        code: 'WorkItemDocumentBacklinkConflict',
    });
    expect(findWorkItemBacklinkTargetFence(memory, workItemId)).toMatchObject({
        activeBacklinkCount: 1,
        version: 1,
    });
});
test('keeps the deepest-tree largest backlink change within 100 actions and rejects the next change before writing', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    seedOwnerAuthorization(memory);
    seedPlanningAuthorization(memory, 1);
    const deepestAccess = {
        ...ownerAccess,
        authorizationSnapshots: [{
                workspaceId: 'workspace-1',
                workspaceMemberKey: 'owner@example.com',
                workspaceMemberVersion: 1,
                planningRevision: 1,
            }],
    };
    let parentId;
    for (let depth = 0; depth < 32; depth += 1) {
        const folder = await client.create({
            workspaceId: 'workspace-1',
            access: deepestAccess,
            kind: 'folder',
            scope: { type: 'workspace' },
            ...(parentId === undefined
                ? {}
                : { parentId }),
            title: `Folder ${depth}`,
        });
        parentId = folder.id;
    }
    const replacedRelationCount = DOCUMENT_MAX_BACKLINK_CHANGE_COUNT / 2;
    const initialRelations = Array.from({
        length: replacedRelationCount,
    }, (_value, index) => createWorkItemRelation(`relation-${index}`, `team/team-a/issue/old-${index}`));
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: deepestAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        parentId,
        title: 'Maximum backlinks',
        blocks: [],
        relations: initialRelations,
    });
    let revision = document.revision;
    for (let offset = 0; offset < replacedRelationCount; offset += 4) {
        const operations = initialRelations
            .slice(offset, offset + 4)
            .map((relation, relationOffset) => ({
            type: 'upsert-relation',
            operationId: `replace-${offset + relationOffset}`,
            relation: {
                ...relation,
                target: {
                    kind: 'work-item',
                    workItemId: `team/team-a/issue/new-${offset + relationOffset}`,
                },
            },
        }));
        const response = await client.applyOperations({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: deepestAccess,
            input: {
                baseRevision: revision,
                clientId: 'editor-1',
                operations,
            },
        });
        revision = response.revision;
    }
    await client.restoreVersion({
        workspaceId: 'workspace-1',
        documentId: document.id,
        versionId: '1',
        expectedRevision: revision,
        access: deepestAccess,
        validateRelationTargets: async () => [],
    });
    expect(memory
        .transactionActionCounts()
        .at(-1)).toBe(96);
    expect(findWorkItemBacklinkTargetFence(memory, 'team/team-a/issue/old-0')).toMatchObject({
        activeBacklinkCount: 1,
    });
    expect(findWorkItemBacklinkTargetFence(memory, 'team/team-a/issue/new-0')).toMatchObject({
        activeBacklinkCount: 0,
    });
    const transactionCount = memory
        .transactionActionCounts()
        .length;
    await expect(client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Too many backlinks',
        blocks: [],
        relations: Array.from({
            length: DOCUMENT_MAX_BACKLINK_CHANGE_COUNT +
                1,
        }, (_value, index) => createWorkItemRelation(`too-many-${index}`, `team/team-a/issue/too-many-${index}`)),
    })).rejects.toMatchObject({
        status: 413,
        code: 'DocumentBacklinkChangeLimitExceeded',
    });
    expect(memory
        .transactionActionCounts()
        .length).toBe(transactionCount);
});
test('links one Document to hundreds of Work Items through bounded atomic changes', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    seedOwnerAuthorization(memory);
    const linkCount = 200;
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Weekly minutes',
        blocks: [],
        relations: [],
    });
    let revision = document.revision;
    for (let offset = 0; offset < linkCount; offset += 4) {
        const response = await client.applyOperations({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerAccess,
            input: {
                baseRevision: revision,
                clientId: 'editor-1',
                operations: Array.from({ length: 4 }, (_value, relationOffset) => ({
                    type: 'upsert-relation',
                    operationId: `link-${offset + relationOffset}`,
                    relation: createWorkItemRelation(`relation-${offset + relationOffset}`, `team/team-a/issue/linked-${offset + relationOffset}`),
                })),
            },
        });
        revision = response.revision;
    }
    const stored = await client.get({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
    });
    expect(stored.relations).toHaveLength(linkCount);
    for (const index of [0, 99, linkCount - 1]) {
        const workItemId = `team/team-a/issue/linked-${index}`;
        expect(findWorkItemBacklinkTargetFence(memory, workItemId)).toMatchObject({ activeBacklinkCount: 1 });
        await expect(client.listBacklinks({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            targetKind: 'work-item',
            targetId: workItemId,
        })).resolves.toMatchObject({
            backlinks: [{
                    documentId: document.id,
                    relation: { id: `relation-${index}` },
                }],
        });
    }
    const unlinked = await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        input: {
            baseRevision: revision,
            clientId: 'editor-1',
            operations: [{
                    type: 'delete-relation',
                    operationId: 'unlink-0',
                    relationId: 'relation-0',
                }],
        },
    });
    expect(unlinked.revision).toBe(revision + 1);
    expect(findWorkItemBacklinkTargetFence(memory, 'team/team-a/issue/linked-0')).toMatchObject({ activeBacklinkCount: 0 });
    await expect(client.listBacklinks({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        targetKind: 'work-item',
        targetId: 'team/team-a/issue/linked-0',
    })).resolves.toMatchObject({ backlinks: [] });
    expect(DOCUMENT_MAX_BACKLINK_COUNT).toBeGreaterThanOrEqual(linkCount);
});
test('deletes a full batch of linked Whiteboard objects in one transaction and caps links per object', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    seedOwnerAuthorization(memory);
    const objectIds = ['card-0', 'card-1', 'card-2', 'card-3'];
    const whiteboard = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'whiteboard',
        scope: { type: 'workspace' },
        title: 'Planning board',
        whiteboard: {
            objects: objectIds.map((id, index) => ({
                id,
                type: 'work-item',
                workItemId: `team/team-a/issue/card-${index}`,
                bounds: { x: index * 120, y: 0, width: 100, height: 60 },
                zIndex: index,
            })),
            connectors: [],
            frames: [],
        },
    });
    const objectRelations = objectIds.flatMap((objectId) => Array.from({ length: DOCUMENT_MAX_ELEMENT_LINK_COUNT - 1 }, (_value, index) => ({
        ...createWorkItemRelation(`${objectId}-relation-${index}`, `team/team-a/issue/${objectId}-linked-${index}`),
        source: { kind: 'whiteboard-object', objectId },
    })));
    let revision = whiteboard.revision;
    for (let offset = 0; offset < objectRelations.length; offset += 4) {
        const response = await client.applyOperations({
            workspaceId: 'workspace-1',
            documentId: whiteboard.id,
            access: ownerAccess,
            input: {
                baseRevision: revision,
                clientId: 'editor-1',
                operations: objectRelations
                    .slice(offset, offset + 4)
                    .map((relation) => ({
                    type: 'upsert-relation',
                    operationId: `link-${relation.id}`,
                    relation,
                })),
            },
        });
        revision = response.revision;
    }
    await expect(client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: whiteboard.id,
        access: ownerAccess,
        input: {
            baseRevision: revision,
            clientId: 'editor-1',
            operations: [{
                    type: 'upsert-relation',
                    operationId: 'one-too-many',
                    relation: {
                        ...createWorkItemRelation('card-0-relation-extra', 'team/team-a/issue/card-0-extra'),
                        source: { kind: 'whiteboard-object', objectId: 'card-0' },
                    },
                }],
        },
    })).rejects.toMatchObject({
        status: 413,
        code: 'DocumentElementLinkLimitExceeded',
    });
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: whiteboard.id,
        access: ownerAccess,
        input: {
            baseRevision: revision,
            clientId: 'editor-1',
            operations: objectIds.map((objectId) => ({
                type: 'delete-object',
                operationId: `delete-${objectId}`,
                objectId,
            })),
        },
    });
    expect(findWorkItemBacklinkTargetFence(memory, 'team/team-a/issue/card-3-linked-5')).toMatchObject({ activeBacklinkCount: 0 });
    expect(findWorkItemBacklinkTargetFence(memory, 'team/team-a/issue/card-0')).toMatchObject({ activeBacklinkCount: 0 });
});
test('keeps elements saved with more than the per-element link limit editable', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    seedOwnerAuthorization(memory);
    const page = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Legacy minutes',
        blocks: [{ id: 'block-1', type: 'paragraph', text: 'Before' }],
    });
    const legacyLinkCount = DOCUMENT_MAX_ELEMENT_LINK_COUNT + 3;
    mutateStoredDocument(memory, page.id, (document) => {
        document.relations = Array.from({ length: legacyLinkCount }, (_value, index) => ({
            ...createGoalRelation(`legacy-${index}`),
            source: { kind: 'block', blockId: 'block-1' },
        }));
    });
    let revision = page.revision + 1;
    const edited = await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: page.id,
        access: ownerAccess,
        input: {
            baseRevision: revision,
            clientId: 'editor-1',
            operations: [{
                    type: 'update-block',
                    operationId: 'edit-text',
                    blockId: 'block-1',
                    block: { id: 'block-1', type: 'paragraph', text: 'After' },
                }],
        },
    });
    revision = edited.revision;
    const unlinked = await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: page.id,
        access: ownerAccess,
        input: {
            baseRevision: revision,
            clientId: 'editor-1',
            operations: [{
                    type: 'delete-relation',
                    operationId: 'unlink-one',
                    relationId: 'relation-legacy-0',
                }],
        },
    });
    revision = unlinked.revision;
    await expect(client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: page.id,
        access: ownerAccess,
        input: {
            baseRevision: revision,
            clientId: 'editor-1',
            operations: [{
                    type: 'upsert-relation',
                    operationId: 'link-more',
                    relation: {
                        ...createGoalRelation('new-goal'),
                        source: { kind: 'block', blockId: 'block-1' },
                    },
                }],
        },
    })).rejects.toMatchObject({
        status: 413,
        code: 'DocumentElementLinkLimitExceeded',
    });
});
test('hashes public tokens at rest, carries allowExport, and checks expiry synchronously', async () => {
    const memory = createMemoryDocumentClient();
    seedOwnerAuthorization(memory);
    let currentTime = new Date('2026-07-18T00:00:00.000Z');
    const client = createClient(memory, () => currentTime);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerShareAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Shared',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'public content' }],
    });
    const result = await client.createPublicShare({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerShareAccess,
        expiresAt: '2026-07-19T00:00:00.000Z',
        allowExport: true,
        idempotencyKey: 'public-share-request-1',
    });
    const retried = await client.createPublicShare({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerShareAccess,
        expiresAt: '2026-07-19T00:00:00.000Z',
        allowExport: true,
        idempotencyKey: 'public-share-request-1',
    });
    const storedJson = JSON.stringify(memory.items());
    const tokenDerivableWithoutServerSecret = createHash('sha256')
        .update('mukuroji-public-share\0workspace-1\0public-share-request-1')
        .digest('base64url');
    expect(storedJson).not.toContain(result.token);
    expect(result.token).not.toBe(tokenDerivableWithoutServerSecret);
    expect(retried).toEqual(result);
    expect(memory.items().filter(({ entryType }) => entryType === 'document-share')).toHaveLength(1);
    expect(memory.items()).toContainEqual(expect.objectContaining({
        entryType: 'document-share',
        tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
        allowExport: true,
    }));
    expect(memory.items()).toContainEqual(expect.objectContaining({
        workspaceId: expect.stringMatching(/^PUBLIC#[a-f0-9]{64}$/u),
        recordKey: 'LINK',
    }));
    const resolved = await client.resolvePublicShare(result.token);
    expect(resolved.document.capabilities).toMatchObject({
        canView: true,
        canExport: true,
        canEdit: false,
    });
    expect(resolved.share.allowExport).toBeTrue();
    await expect(client.createPublicShare({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerShareAccess,
        expiresAt: '2026-07-19T00:00:00.000Z',
        allowExport: false,
        idempotencyKey: 'public-share-request-1',
    })).rejects.toMatchObject({
        code: 'DocumentShareIdempotencyConflict',
        status: 409,
    });
    currentTime = new Date('2026-07-19T00:00:00.000Z');
    await expect(client.resolvePublicShare(result.token)).rejects.toMatchObject({
        code: 'DocumentPublicShareNotFound',
        status: 404,
    });
});
test('lists and revokes public shares across paginated Query results', async () => {
    const memory = createMemoryDocumentClient();
    seedOwnerAuthorization(memory);
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerShareAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Paginated shares',
    });
    const shares = await Promise.all([
        client.createPublicShare({
            workspaceId: 'workspace-1',
            documentId: created.id,
            access: ownerShareAccess,
            expiresAt: '2026-07-19T00:00:00.000Z',
            idempotencyKey: 'paginated-share-1',
        }),
        client.createPublicShare({
            workspaceId: 'workspace-1',
            documentId: created.id,
            access: ownerShareAccess,
            expiresAt: '2026-07-19T00:00:00.000Z',
            idempotencyKey: 'paginated-share-2',
        }),
        client.createPublicShare({
            workspaceId: 'workspace-1',
            documentId: created.id,
            access: ownerShareAccess,
            expiresAt: '2026-07-19T00:00:00.000Z',
            idempotencyKey: 'paginated-share-3',
        }),
    ]);
    memory.setQueryPageSize(1);
    const listed = await client.listPublicShares({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerShareAccess,
    });
    expect(listed.map(({ id }) => id).sort())
        .toEqual(shares
        .map(({ share }) => share.id)
        .sort());
    const laterPageShare = listed.at(-1);
    expect(laterPageShare).toBeDefined();
    if (laterPageShare === undefined) {
        throw new Error('Expected a share from a later Query page.');
    }
    const revoked = await client.revokePublicShare({
        workspaceId: 'workspace-1',
        documentId: created.id,
        shareId: laterPageShare.id,
        access: ownerShareAccess,
    });
    expect(revoked).toMatchObject({
        id: laterPageShare.id,
        revokedAt: expect.any(String),
    });
    expect(await client.listPublicShares({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerShareAccess,
    })).toContainEqual(expect.objectContaining({
        id: laterPageShare.id,
        revokedAt: expect.any(String),
    }));
});
test('hides malformed public-token lookup rows', async () => {
    const memory = createMemoryDocumentClient();
    seedOwnerAuthorization(memory);
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerShareAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Malformed public link',
        blocks: [],
    });
    const shared = await client.createPublicShare({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerShareAccess,
        expiresAt: '2026-07-19T00:00:00.000Z',
    });
    const link = memory.items().find(({ entryType }) => entryType === 'document-public-link');
    if (link === undefined) {
        throw new Error('Expected a public-token lookup row.');
    }
    memory.put({
        ...link,
        targetWorkspaceId: 42,
    });
    await expect(client.resolvePublicShare(shared.token)).rejects.toMatchObject({
        status: 404,
        code: 'DocumentPublicShareNotFound',
    });
});
test('permanently invalidates descendant public links across ancestor archive and permits archived revocation', async () => {
    const memory = createMemoryDocumentClient();
    seedOwnerAuthorization(memory);
    const client = createClient(memory);
    const folder = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'folder',
        scope: { type: 'workspace' },
        title: 'Shared folder',
    });
    const child = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        parentId: folder.id,
        title: 'Shared child',
        blocks: [{
                id: 'block-a',
                type: 'paragraph',
                text: 'shared',
            }],
    });
    const retained = await client.createPublicShare({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: ownerShareAccess,
        expiresAt: '2026-07-19T00:00:00.000Z',
        idempotencyKey: 'ancestor-archive-retained',
    });
    const revoked = await client.createPublicShare({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: ownerShareAccess,
        expiresAt: '2026-07-19T00:00:00.000Z',
        idempotencyKey: 'ancestor-archive-revoked',
    });
    const archived = await client.archive({
        workspaceId: 'workspace-1',
        documentId: folder.id,
        access: ownerAccess,
        expectedRevision: 1,
    });
    await expect(client.resolvePublicShare(retained.token)).rejects.toMatchObject({
        code: 'DocumentPublicShareNotFound',
        status: 404,
    });
    expect(await client.listPublicShares({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: ownerShareAccess,
    })).toHaveLength(2);
    expect(await client.revokePublicShare({
        workspaceId: 'workspace-1',
        documentId: child.id,
        shareId: revoked.share.id,
        access: ownerShareAccess,
    })).toMatchObject({
        id: revoked.share.id,
        revokedAt: expect.any(String),
    });
    await client.restoreArchived({
        workspaceId: 'workspace-1',
        documentId: folder.id,
        access: ownerAccess,
        expectedRevision: archived.revision,
    });
    await expect(client.resolvePublicShare(retained.token)).rejects.toMatchObject({
        code: 'DocumentPublicShareNotFound',
        status: 404,
    });
    const replacement = await client.createPublicShare({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: ownerShareAccess,
        expiresAt: '2026-07-19T00:00:00.000Z',
        idempotencyKey: 'ancestor-archive-replacement',
    });
    expect(await client.resolvePublicShare(replacement.token)).toMatchObject({
        document: { id: child.id },
    });
});
test('condition-checks authorization generations in the public share transaction', async () => {
    const memory = createMemoryDocumentClient();
    seedOwnerAuthorization(memory);
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Authorization race',
        blocks: [],
    });
    memory.beforeTransaction(() => {
        seedOwnerAuthorization(memory, 2);
    });
    await expect(client.createPublicShare({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerShareAccess,
        expiresAt: '2026-07-19T00:00:00.000Z',
    })).rejects.toMatchObject({
        code: 'DocumentAuthorizationChanged',
        status: 409,
    });
    expect(memory.items().filter(({ entryType }) => entryType === 'document-share' ||
        entryType ===
            'document-public-link')).toEqual([]);
    const refreshedAccess = {
        ...ownerAccess,
        authorizationSnapshots: [{
                workspaceId: 'workspace-1',
                workspaceMemberKey: 'owner@example.com',
                workspaceMemberVersion: 2,
                planningRevision: 0,
            }],
    };
    expect(await client.createPublicShare({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: refreshedAccess,
        expiresAt: '2026-07-19T00:00:00.000Z',
    })).toMatchObject({
        share: { documentId: created.id },
    });
});
test('stores text anchors and presence selections losslessly with a unified TTL attribute', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Collaboration',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'hello @alice' }],
    });
    const comment = await client.createComment({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        body: 'Please ask @alice',
        mentions: [{ userId: 'alice@example.com', offset: 11, length: 6 }],
        anchor: { type: 'text', blockId: 'block-a', start: 0, end: 5 },
    });
    await client.heartbeatPresence({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        clientId: 'browser-tab-1',
        displayName: 'Owner',
        color: '#123456',
        selection: {
            type: 'text',
            blockId: 'block-a',
            anchorOffset: 1,
            focusOffset: 4,
        },
    });
    expect(comment).toMatchObject({
        mentions: [{ userId: 'alice@example.com', offset: 11, length: 6 }],
        anchor: { type: 'text', blockId: 'block-a', start: 0, end: 5 },
    });
    expect(await client.listPresence({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
    })).toEqual([expect.objectContaining({
            selection: {
                type: 'text',
                blockId: 'block-a',
                anchorOffset: 1,
                focusOffset: 4,
            },
        })]);
    const presenceRow = memory.items().find(({ entryType }) => entryType === 'document-presence');
    expect(presenceRow).toHaveProperty('expiresAtEpoch');
    expect(presenceRow).not.toHaveProperty('expiresAt');
});
test('stores document mention notification source events atomically with comments', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory, () => new Date('2026-07-18T00:00:00.000Z'), 'audit-events-table');
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Mention source',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'content' }],
    });
    const auditContext = createMutationAuditContext({
        workspaceId: 'workspace-1',
        actor: {
            id: ownerAccess.memberKey,
            kind: 'user',
            displayName: 'Owner',
        },
        idempotencyKey: 'comment-mention-1',
        request: {
            method: 'POST',
            path: `/api/documents/${document.id}/comments`,
            body: { body: 'Ask @Mina' },
        },
        source: { kind: 'api' },
        occurredAt: '2026-07-18T00:00:00.000Z',
    });
    const comment = await client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Ask @Mina and @Owner',
        mentions: [
            { userId: 'mina@example.com', offset: 4, length: 5 },
            { userId: ownerAccess.memberKey, offset: 14, length: 6 },
        ],
        commentId: 'comment-mention-1',
        auditContext,
    });
    const auditEvent = memory.items().find(({ eventType }) => eventType === 'document.comment.created');
    expect(comment.id).toBe('comment-mention-1');
    expect(auditEvent).toMatchObject({
        entity: { id: document.id, type: 'document' },
        metadata: {
            actorMemberKey: ownerAccess.memberKey,
            commentId: comment.id,
            deepLink: `/documents/${document.id}?context=comments&commentId=${comment.id}`,
            notificationCandidates: [{
                    memberKey: 'mina@example.com',
                    reason: 'mention',
                }],
            notificationTitle: 'Mention source',
        },
    });
});
test('notifies thread participants of replies and lets authors edit and delete only their own comments', async () => {
    const memory = createMemoryDocumentClient();
    let clock = Date.parse('2026-07-18T00:00:00.000Z');
    const client = createClient(memory, () => new Date(clock += 1_000), 'audit-events-table');
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Thread source',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'content' }],
    });
    const replierAccess = { ...ownerAccess, memberKey: 'mina@example.com' };
    const thirdAccess = { ...ownerAccess, memberKey: 'kai@example.com' };
    /**
     * Builds an audit context for one comment mutation.
     *
     * @param key - Idempotency key of the mutation.
     * @param actorId - Member who acts.
     * @returns Mutation audit context.
     */
    const audit = (key, actorId) => createMutationAuditContext({
        workspaceId: 'workspace-1',
        actor: { id: actorId, kind: 'user', displayName: actorId },
        idempotencyKey: key,
        request: { method: 'POST', path: `/api/documents/${document.id}/comments`, body: { key } },
        source: { kind: 'api' },
        occurredAt: '2026-07-18T00:00:00.000Z',
    });
    const root = await client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Root',
        mentions: [],
    });
    await client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: replierAccess,
        body: 'First reply',
        mentions: [],
        parentCommentId: root.id,
        auditContext: audit('reply-1', replierAccess.memberKey),
    });
    await client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: thirdAccess,
        body: 'Second reply',
        mentions: [],
        parentCommentId: root.id,
        commentId: 'reply-2',
        auditContext: audit('reply-2', thirdAccess.memberKey),
    });
    const secondReplyEvent = memory.items().find(({ eventType, metadata }) => eventType === 'document.comment.replied' &&
        typeof metadata === 'object' && metadata !== null &&
        'commentId' in metadata && metadata.commentId === 'reply-2');
    expect(secondReplyEvent).toMatchObject({
        metadata: {
            notificationCandidates: [
                { memberKey: ownerAccess.memberKey.toLowerCase(), reason: 'reply' },
                { memberKey: 'mina@example.com', reason: 'reply' },
            ],
        },
    });
    await expect(client.updateComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        commentId: 'reply-2',
        access: replierAccess,
        body: 'Not mine',
        mentions: [],
    })).rejects.toMatchObject({ status: 403, code: 'DocumentCommentAuthorRequired' });
    const edited = await client.updateComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        commentId: 'reply-2',
        access: thirdAccess,
        body: 'Edited for @Mina',
        mentions: [{ userId: 'mina@example.com', offset: 11, length: 5 }],
        auditContext: audit('edit-1', thirdAccess.memberKey),
    });
    expect(edited).toMatchObject({ body: 'Edited for @Mina', editedAt: expect.any(String) });
    expect(memory.items().find(({ eventType }) => eventType === 'document.comment.updated')).toMatchObject({
        metadata: { notificationCandidates: [{ memberKey: 'mina@example.com', reason: 'mention' }] },
    });
    const deleted = await client.deleteComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        commentId: 'reply-2',
        access: thirdAccess,
    });
    expect(deleted).toMatchObject({ body: '', mentions: [], deletedAt: expect.any(String) });
    expect(await client.deleteComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        commentId: 'reply-2',
        access: thirdAccess,
    })).toEqual(deleted);
    await expect(client.updateComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        commentId: 'reply-2',
        access: thirdAccess,
        body: 'Again',
        mentions: [],
    })).rejects.toMatchObject({ status: 409, code: 'DocumentCommentDeleted' });
    const listed = await client.listComments({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
    });
    expect(listed.comments.find(({ id }) => id === 'reply-2')).toMatchObject({ body: '', deletedAt: expect.any(String) });
});
test('notifies every thread participant through the participant index, backfilling older threads', async () => {
    const memory = createMemoryDocumentClient();
    let clock = Date.parse('2026-07-18T00:00:00.000Z');
    const client = createClient(memory, () => new Date(clock += 1_000), 'audit-events-table');
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Long thread',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'content' }],
    });
    /**
     * Adds a reply to the fixed root comment of the test Document, with an audit context of its own.
     *
     * @param memberKey - Member who replies.
     * @param commentId - ID of the reply, also its idempotency key.
     * @returns The created reply.
     */
    const reply = async (memberKey, commentId) => client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: { ...ownerAccess, memberKey },
        body: `Reply from ${memberKey}`,
        mentions: [],
        parentCommentId: 'root',
        commentId,
        auditContext: createMutationAuditContext({
            workspaceId: 'workspace-1',
            actor: { id: memberKey, kind: 'user', displayName: memberKey },
            idempotencyKey: commentId,
            request: { method: 'POST', path: `/api/documents/${document.id}/comments`, body: { commentId } },
            source: { kind: 'api' },
        }),
    });
    await client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Root',
        mentions: [],
        commentId: 'root',
    });
    // Many unrelated comments push the early repliers past the old ten-page bound.
    for (let index = 0; index < 30; index += 1) {
        await client.createComment({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerAccess,
            body: `Other ${index}`,
            mentions: [],
            commentId: `other-${index}`,
        });
    }
    await reply('mina@example.com', 'reply-1');
    // Simulates a thread written before the participant index existed.
    for (const item of memory.items()) {
        if (item.entryType === 'document-comment-participant' ||
            item.entryType === 'document-comment-participant-index') {
            memory.remove(String(item.workspaceId), String(item.recordKey));
        }
    }
    memory.setQueryPageSize(2);
    /**
     * Reads the reply notification candidates of one reply.
     *
     * @param commentId - Reply comment ID.
     * @returns Member keys notified because of the reply.
     */
    const replyCandidates = (commentId) => {
        const event = memory.items().find(({ eventType, metadata }) => eventType === 'document.comment.replied' &&
            typeof metadata === 'object' && metadata !== null &&
            'commentId' in metadata && metadata.commentId === commentId);
        if (!event || typeof event.metadata !== 'object' || event.metadata === null)
            return undefined;
        return 'notificationCandidates' in event.metadata ? event.metadata.notificationCandidates : undefined;
    };
    await reply('kai@example.com', 'reply-2');
    expect(replyCandidates('reply-2')).toEqual([
        { memberKey: ownerAccess.memberKey.toLowerCase(), reason: 'reply' },
        { memberKey: 'mina@example.com', reason: 'reply' },
    ]);
    // The older thread was backfilled and marked complete, so the next reply reads only its index.
    expect(memory.items()
        .filter((item) => item.entryType === 'document-comment-participant')
        .map(({ memberKey }) => memberKey)
        .sort()).toEqual(['kai@example.com', 'mina@example.com', ownerAccess.memberKey.toLowerCase()]);
    expect(memory.items().filter((item) => item.entryType === 'document-comment-participant-index'))
        .toHaveLength(1);
    memory.remove('workspace-1', String(memory.items().find(({ id }) => id === 'reply-1')?.recordKey));
    await reply('ren@example.com', 'reply-3');
    expect(replyCandidates('reply-3')).toEqual([
        { memberKey: ownerAccess.memberKey.toLowerCase(), reason: 'reply' },
        { memberKey: 'kai@example.com', reason: 'reply' },
        { memberKey: 'mina@example.com', reason: 'reply' },
    ]);
});
test('keeps reading an older thread too large to backfill, even after the root author replies', async () => {
    const memory = createMemoryDocumentClient();
    let clock = Date.parse('2026-07-18T00:00:00.000Z');
    const client = createClient(memory, () => new Date(clock += 1_000), 'audit-events-table');
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Large thread',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'content' }],
    });
    /**
     * Adds a reply to the fixed root comment of the test Document, with an audit context of its own.
     *
     * @param memberKey - Member who replies.
     * @param commentId - ID of the reply, also its idempotency key.
     * @returns The created reply.
     */
    const reply = async (memberKey, commentId) => client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: { ...ownerAccess, memberKey },
        body: `Reply from ${memberKey}`,
        mentions: [],
        parentCommentId: 'root',
        commentId,
        auditContext: createMutationAuditContext({
            workspaceId: 'workspace-1',
            actor: { id: memberKey, kind: 'user', displayName: memberKey },
            idempotencyKey: commentId,
            request: { method: 'POST', path: `/api/documents/${document.id}/comments`, body: { commentId } },
            source: { kind: 'api' },
        }),
    });
    await client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Root',
        mentions: [],
        commentId: 'root',
    });
    // More repliers than one reply transaction backfills, written before the index existed.
    for (let index = 0; index < 26; index += 1) {
        await reply(`member-${index}@example.com`, `legacy-${index}`);
    }
    for (const item of memory.items()) {
        if (item.entryType === 'document-comment-participant' ||
            item.entryType === 'document-comment-participant-index') {
            memory.remove(String(item.workspaceId), String(item.recordKey));
        }
    }
    // The root author's reply adds its own row but must not mark the older index complete.
    await reply(ownerAccess.memberKey, 'owner-reply');
    expect(memory.items().filter((item) => item.entryType === 'document-comment-participant-index'))
        .toEqual([]);
    await reply('late@example.com', 'late-reply');
    const lateEvent = memory.items().find(({ eventType, metadata }) => eventType === 'document.comment.replied' &&
        typeof metadata === 'object' && metadata !== null &&
        'commentId' in metadata && metadata.commentId === 'late-reply');
    const candidates = lateEvent && typeof lateEvent.metadata === 'object' && lateEvent.metadata !== null &&
        'notificationCandidates' in lateEvent.metadata && Array.isArray(lateEvent.metadata.notificationCandidates)
        ? lateEvent.metadata.notificationCandidates
        : [];
    // Every historical replier is still found by reading all comment pages.
    expect(candidates).toHaveLength(27);
});
/**
 * Builds a data migration row store over the in-memory Documents table, reading one partition
 * in key order from the rows present when it is created.
 *
 * @param memory - In-memory Documents table.
 * @returns The row store.
 */
function createMemoryDocumentsRowStore(memory) {
    /**
     * Builds the map key of a stored row from its partition and sort keys.
     *
     * @param row - Stored row or key.
     * @returns The `workspaceId|recordKey` key.
     */
    const keyOf = (row) => `${String(row.workspaceId)}|${String(row.recordKey)}`;
    /**
     * Reads the current stored row with a map key.
     *
     * @param key - `workspaceId|recordKey` key.
     * @returns The row, or undefined when none is stored.
     */
    const find = (key) => memory.items().find((row) => keyOf(row) === key);
    const keys = memory.items().map(keyOf).sort();
    return {
        targetTable: 'documents-table',
        listPartitions: () => ['segment-0-of-1'],
        readPage: async ({ cursor, limit }) => {
            const start = cursor === undefined ? 0 : Number(cursor);
            const rows = keys.slice(start, start + limit).flatMap((key) => {
                const row = find(key);
                return row === undefined ? [] : [row];
            });
            return start + limit < keys.length ? { rows, nextCursor: String(start + limit) } : { rows };
        },
        getRow: async (key) => find(keyOf(key)),
        replaceRow: async () => 'condition-failed',
        writeDerivedRows: async ({ sourceKey, rows }) => {
            if (find(keyOf(sourceKey)) === undefined)
                return 'condition-failed';
            for (const row of rows)
                memory.put({ ...row });
            return 'replaced';
        },
    };
}
test('the participant index migration backfills older threads so replies read only the index', async () => {
    const memory = createMemoryDocumentClient();
    let clock = Date.parse('2026-07-18T00:00:00.000Z');
    const client = createClient(memory, () => new Date(clock += 1_000), 'audit-events-table');
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Migrated thread',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'content' }],
    });
    /**
     * Adds a reply to the fixed root comment of the test Document, with an audit context of its own.
     *
     * @param memberKey - Member who replies.
     * @param commentId - ID of the reply, also its idempotency key.
     * @returns The created reply.
     */
    const reply = async (memberKey, commentId) => client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: { ...ownerAccess, memberKey },
        body: `Reply from ${memberKey}`,
        mentions: [],
        parentCommentId: 'root',
        commentId,
        auditContext: createMutationAuditContext({
            workspaceId: 'workspace-1',
            actor: { id: memberKey, kind: 'user', displayName: memberKey },
            idempotencyKey: commentId,
            request: { method: 'POST', path: `/api/documents/${document.id}/comments`, body: { commentId } },
            source: { kind: 'api' },
        }),
    });
    await client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Root',
        mentions: [],
        commentId: 'root',
    });
    // More repliers than one reply transaction backfills, written before the index existed.
    for (let index = 0; index < 26; index += 1) {
        await reply(`Member-${index}@example.com`, `legacy-${index}`);
    }
    for (const item of memory.items()) {
        if (item.entryType === 'document-comment-participant' ||
            item.entryType === 'document-comment-participant-index') {
            memory.remove(String(item.workspaceId), String(item.recordKey));
        }
    }
    const commentCount = memory.items().filter(({ entryType }) => entryType === 'document-comment').length;
    expect(commentCount).toBe(27);
    expect(() => assertValidDataMigrationRegistry([documentCommentParticipantIndexMigration])).not.toThrow();
    const runInput = {
        definition: documentCommentParticipantIndexMigration,
        rowStore: createMemoryDocumentsRowStore(memory),
        checkpointStore: createMemoryCheckpointStore(),
        clock: createManualClock(),
        runId: 'run-1',
        operator: 'arn:aws:sts::123456789012:assumed-role/migration-operator/session',
        pageSize: 10,
        maxPages: 100,
        maxWritesPerSecond: 1000,
    };
    /**
     * Verifies the participant index migration against the rows stored now.
     *
     * @returns The verification result.
     */
    const verify = () => verifyDataMigration({
        definition: documentCommentParticipantIndexMigration,
        rowStore: runInput.rowStore,
        checkpointStore: runInput.checkpointStore,
        pageSize: 10,
        maxPages: 100,
    });
    const dryRun = await runDataMigration({ ...runInput, mode: 'dry-run' });
    expect(dryRun.counters.migrated).toBe(commentCount);
    expect(memory.items().filter(({ entryType }) => entryType === 'document-comment-participant')).toEqual([]);
    expect(await verify()).toMatchObject({ status: 'fail', pendingRows: commentCount });
    const applied = await runDataMigration({ ...runInput, mode: 'apply' });
    expect(applied).toMatchObject({ status: 'completed' });
    expect(applied.counters.migrated).toBe(commentCount);
    expect(await verify()).toMatchObject({ status: 'pass', pendingRows: 0, migratedRows: commentCount });
    expect(memory.items()
        .filter((item) => item.entryType === 'document-comment-participant')
        .map(({ memberKey }) => memberKey)
        .sort()).toEqual([
        ...Array.from({ length: 26 }, (_, index) => `member-${index}@example.com`),
        ownerAccess.memberKey.toLowerCase(),
    ].sort());
    expect(memory.items().filter((item) => item.entryType === 'document-comment-participant-index'))
        .toHaveLength(1);
    // A replier whose comment row is gone is still notified, so the reply read the index alone.
    memory.remove('workspace-1', String(memory.items().find(({ id }) => id === 'legacy-0')?.recordKey));
    await reply('late@example.com', 'late-reply');
    const lateEvent = memory.items().find(({ eventType, metadata }) => eventType === 'document.comment.replied' &&
        typeof metadata === 'object' && metadata !== null &&
        'commentId' in metadata && metadata.commentId === 'late-reply');
    const candidates = lateEvent && typeof lateEvent.metadata === 'object' && lateEvent.metadata !== null &&
        'notificationCandidates' in lateEvent.metadata && Array.isArray(lateEvent.metadata.notificationCandidates)
        ? lateEvent.metadata.notificationCandidates
        : [];
    expect(candidates).toHaveLength(27);
    expect(candidates).toContainEqual({ memberKey: 'member-0@example.com', reason: 'reply' });
    // A live reply writes the same participant row the migration derives from it.
    const lateComment = memory.items().find(({ id, entryType }) => id === 'late-reply' && entryType === 'document-comment');
    expect(lateComment).toBeDefined();
    const [derivedLate] = documentCommentParticipantIndexMigration.derive(lateComment ?? {});
    expect(memory.items().find(({ recordKey }) => recordKey === derivedLate?.recordKey)).toEqual(derivedLate);
});
test('the participant index migration stops on a malformed comment row', async () => {
    const memory = createMemoryDocumentClient();
    memory.put({
        workspaceId: 'workspace-1',
        recordKey: 'COMMENT#broken',
        entryType: 'document-comment',
        id: 'broken',
    });
    memory.put({ workspaceId: 'workspace-1', recordKey: 'DOCUMENT#doc-1', entryType: 'document' });
    expect(documentCommentParticipantIndexMigration.classify(memory.items()[0] ?? {})).toBe('unknown');
    expect(documentCommentParticipantIndexMigration.classify(memory.items()[1] ?? {})).toBe('unrelated');
    const report = await runDataMigration({
        definition: documentCommentParticipantIndexMigration,
        rowStore: createMemoryDocumentsRowStore(memory),
        checkpointStore: createMemoryCheckpointStore(),
        clock: createManualClock(),
        runId: 'run-1',
        operator: 'arn:aws:sts::123456789012:assumed-role/migration-operator/session',
        mode: 'apply',
        pageSize: 10,
        maxPages: 100,
        maxWritesPerSecond: 1000,
    });
    expect(report).toMatchObject({ status: 'failed', failureCode: 'UNKNOWN_ROW' });
    expect(memory.items()).toHaveLength(2);
});
test('replays an idempotent comment edit or delete without rewriting a newer change', async () => {
    const memory = createMemoryDocumentClient();
    let clock = Date.parse('2026-07-18T00:00:00.000Z');
    const client = createClient(memory, () => new Date(clock += 1_000));
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Idempotent edits',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'content' }],
    });
    await client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Original',
        mentions: [],
        commentId: 'comment-1',
    });
    /**
     * Edits the fixed comment of the test Document with the given body and idempotency key.
     *
     * @param body - New body.
     * @param idempotencyKey - Idempotency key of the edit.
     * @returns The edited comment.
     */
    const edit = (body, idempotencyKey) => client.updateComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        commentId: 'comment-1',
        access: ownerAccess,
        body,
        mentions: [],
        idempotencyKey,
    });
    const first = await edit('First edit', 'edit-key-1');
    const second = await edit('Second edit', 'edit-key-2');
    // The lost-response retry of the first edit returns its own result and keeps the newer edit.
    expect(await edit('First edit', 'edit-key-1')).toEqual(first);
    const replayRequest = {
        workspaceId: 'workspace-1',
        documentId: document.id,
        commentId: 'comment-1',
        access: ownerAccess,
        body: 'First edit',
        mentions: [],
        idempotencyKey: 'edit-key-1',
    };
    // The API answers a recorded edit before it validates the mentions again.
    expect(await client.getCommentUpdateReplay(replayRequest)).toEqual(first);
    expect(await client.getCommentUpdateReplay({ ...replayRequest, idempotencyKey: 'edit-key-unused' }))
        .toBeUndefined();
    await expect(client.getCommentUpdateReplay({ ...replayRequest, body: 'Other body' }))
        .rejects.toMatchObject({ status: 409, code: 'DocumentCommentIdempotencyConflict' });
    // The replay is read only for a caller who may still comment on the Document.
    await expect(client.getCommentUpdateReplay({
        ...replayRequest,
        access: { memberKey: ownerAccess.memberKey, workspaceRole: 'guest' },
    })).rejects.toMatchObject({ status: 403 });
    const listed = await client.listComments({ workspaceId: 'workspace-1', documentId: document.id, access: ownerAccess });
    expect(listed.comments.find(({ id }) => id === 'comment-1')).toEqual(second);
    await expect(edit('Different body', 'edit-key-1'))
        .rejects.toMatchObject({ status: 409, code: 'DocumentCommentIdempotencyConflict' });
    /**
     * Deletes the fixed comment of the test Document with the given idempotency key.
     *
     * @param idempotencyKey - Idempotency key of the delete.
     * @returns The deleted comment placeholder.
     */
    const deleteWithKey = (idempotencyKey) => client.deleteComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        commentId: 'comment-1',
        access: ownerAccess,
        idempotencyKey,
    });
    await expect(deleteWithKey('edit-key-2'))
        .rejects.toMatchObject({ status: 409, code: 'DocumentCommentIdempotencyConflict' });
    const deleted = await deleteWithKey('delete-key-1');
    expect(deleted).toMatchObject({ body: '', deletedAt: expect.any(String) });
    expect(await deleteWithKey('delete-key-1')).toEqual(deleted);
    // A new key that deletes the comment again is recorded too, so it cannot then delete another one.
    expect(await deleteWithKey('delete-key-2')).toEqual(deleted);
    await client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Another',
        mentions: [],
        commentId: 'comment-2',
    });
    await expect(client.deleteComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        commentId: 'comment-2',
        access: ownerAccess,
        idempotencyKey: 'delete-key-2',
    })).rejects.toMatchObject({ status: 409, code: 'DocumentCommentIdempotencyConflict' });
    // A key is bound to its actor: another member's identical key is not a replay of this one.
    await expect(client.updateComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        commentId: 'comment-1',
        access: { ...ownerAccess, memberKey: 'mina@example.com' },
        body: 'First edit',
        mentions: [],
        idempotencyKey: 'edit-key-1',
    })).rejects.toMatchObject({ status: 403, code: 'DocumentCommentAuthorRequired' });
});
test('does not let a resolve and an edit or delete with the same timestamp undo each other', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory, () => new Date('2026-07-18T00:00:00.000Z'));
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Same millisecond',
        blocks: [],
    });
    await client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Original',
        mentions: [],
        commentId: 'root',
    });
    /**
     * Reads the stored row of the root comment.
     *
     * @returns The row.
     */
    const commentRow = () => {
        const row = memory.items().find((item) => item.entryType === 'document-comment' && item.id === 'root');
        if (row === undefined)
            throw new Error('The comment row should exist.');
        return row;
    };
    /**
     * Commits a change to the comment row with the timestamp it already has, as a concurrent
     * writer whose clock reads the same millisecond does, right before the next transaction. Like
     * every comment write, it raises the revision.
     *
     * @param change - Fields the concurrent writer sets.
     */
    const concurrently = (change) => {
        memory.beforeTransaction(() => {
            const row = commentRow();
            memory.put({ ...row, ...change, revision: Number(row.revision ?? 0) + 1 });
        });
    };
    const resolve = () => client.resolveComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        commentId: 'root',
        access: ownerAccess,
        resolved: true,
    });
    concurrently({ body: 'Edited' });
    await expect(resolve()).rejects.toMatchObject({ status: 409, code: 'DocumentCommentConflict' });
    expect(commentRow()).toMatchObject({ body: 'Edited', resolved: false });
    concurrently({ body: '', mentions: [], deletedAt: '2026-07-18T00:00:00.000Z' });
    await expect(resolve()).rejects.toMatchObject({ status: 409, code: 'DocumentCommentConflict' });
    expect(commentRow()).toMatchObject({ body: '', deletedAt: expect.any(String) });
    memory.put({ ...commentRow(), body: 'Edited', mentions: [], deletedAt: undefined });
    concurrently({ resolved: true });
    await expect(client.updateComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        commentId: 'root',
        access: ownerAccess,
        body: 'Edited again',
        mentions: [],
    })).rejects.toMatchObject({ status: 409, code: 'DocumentCommentConflict' });
    expect(commentRow()).toMatchObject({ body: 'Edited', resolved: true });
});
test('does not let two edits of a comment in the same millisecond overwrite each other', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory, () => new Date('2026-07-18T00:00:00.000Z'));
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Same millisecond edits',
        blocks: [],
    });
    await client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Original',
        mentions: [],
        commentId: 'root',
    });
    /**
     * Reads the stored row of the root comment.
     *
     * @returns The row.
     */
    const commentRow = () => {
        const row = memory.items().find((item) => item.entryType === 'document-comment' && item.id === 'root');
        if (row === undefined)
            throw new Error('The comment row should exist.');
        return row;
    };
    /**
     * Edits the root comment.
     *
     * @param body - New body.
     * @returns The edited comment.
     */
    const edit = (body) => client.updateComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        commentId: 'root',
        access: ownerAccess,
        body,
        mentions: [],
    });
    expect(commentRow()).toMatchObject({ revision: 1 });
    // Edits one after another in the same millisecond each raise the revision, and the response
    // keeps the revision to the server.
    const first = await edit('First');
    expect(first).not.toHaveProperty('revision');
    await edit('Second');
    expect(commentRow()).toMatchObject({ body: 'Second', revision: 3 });
    // Another edit commits between this edit's read and write, with the same timestamp.
    memory.beforeTransaction(() => {
        memory.put({ ...commentRow(), body: 'Concurrent', revision: Number(commentRow().revision) + 1 });
    });
    await expect(edit('Late')).rejects.toMatchObject({ status: 409, code: 'DocumentCommentConflict' });
    expect(commentRow()).toMatchObject({ body: 'Concurrent', revision: 4 });
    // A row stored before revisions existed is edited as revision 0, and an edit that gave it a
    // revision in the meantime is a conflict.
    const { revision: _revision, ...legacy } = commentRow();
    memory.put(legacy);
    memory.beforeTransaction(() => {
        memory.put({ ...commentRow(), body: 'Concurrent on legacy', revision: 1 });
    });
    await expect(edit('Late on legacy')).rejects.toMatchObject({ status: 409, code: 'DocumentCommentConflict' });
    memory.put(legacy);
    await edit('Legacy edited');
    expect(commentRow()).toMatchObject({ body: 'Legacy edited', revision: 1 });
    // A malformed revision is refused instead of being written over.
    memory.put({ ...commentRow(), revision: 'x' });
    await expect(edit('Broken')).rejects.toMatchObject({ code: 'InvalidStoredDocumentData' });
});
test('names a keyed comment edit audit event by the change, so the key can change another Document or a later version', async () => {
    const memory = createMemoryDocumentClient();
    let clock = Date.parse('2026-07-18T00:00:00.000Z');
    const client = createClient(memory, () => new Date(clock += 1_000), 'audit-events-table');
    /**
     * Creates a page with one comment of the owner.
     *
     * @param title - Page title.
     * @returns The page ID.
     */
    const pageWithComment = async (title) => {
        const document = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            title,
            blocks: [{ id: 'block-a', type: 'paragraph', text: 'content' }],
        });
        await client.createComment({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerAccess,
            body: 'Original',
            mentions: [],
            commentId: 'comment-1',
        });
        return document.id;
    };
    /**
     * Edits the owner's comment with one fixed key and the audit context the API builds from it.
     *
     * @param documentId - Page that owns the comment.
     * @param body - New body.
     * @returns The edited comment.
     */
    const edit = (documentId, body) => client.updateComment({
        workspaceId: 'workspace-1',
        documentId,
        commentId: 'comment-1',
        access: ownerAccess,
        body,
        mentions: [],
        idempotencyKey: 'shared-key',
        auditContext: createMutationAuditContext({
            workspaceId: 'workspace-1',
            actor: { id: ownerAccess.memberKey, kind: 'user', displayName: 'Owner' },
            idempotencyKey: 'shared-key',
            request: { method: 'PATCH', path: `/api/documents/${documentId}/comments/comment-1`, body: { body } },
            source: { kind: 'api' },
        }),
    });
    const first = await pageWithComment('First');
    const second = await pageWithComment('Second');
    expect(await edit(first, 'Edited first')).toMatchObject({ body: 'Edited first' });
    // The receipt is per Document, so the same key edits the other Document's comment too.
    expect(await edit(second, 'Edited second')).toMatchObject({ body: 'Edited second' });
    // After the receipt expires, the key edits the comment again instead of meeting the first audit event.
    clock += 31 * 24 * 60 * 60 * 1_000;
    expect(await edit(first, 'Edited again')).toMatchObject({ body: 'Edited again' });
    const audited = memory.items().filter((item) => item.eventType === 'document.comment.updated');
    expect(audited).toHaveLength(3);
});
test('records Document lifecycle, permission, public link, and export audit events with the change', async () => {
    const memory = createMemoryDocumentClient();
    seedOwnerAuthorization(memory);
    const client = createClient(memory, () => new Date('2026-07-18T00:00:00.000Z'), 'audit-events-table');
    let sequence = 0;
    /** Creates a distinct request audit context, as one API request does. */
    const auditContext = () => createMutationAuditContext({
        workspaceId: 'workspace-1',
        actor: { id: ownerShareAccess.memberKey, kind: 'user', displayName: 'Owner' },
        idempotencyKey: `document-audit-${++sequence}`,
        request: { method: 'POST', path: '/api/documents', body: {} },
        source: { kind: 'api' },
        occurredAt: '2026-07-18T00:00:00.000Z',
    });
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerShareAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Audited page',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'secret body' }],
        auditContext: auditContext(),
    });
    const renamed = await client.update({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerShareAccess,
        expectedRevision: document.revision,
        title: 'Renamed page',
        auditContext: auditContext(),
    });
    const shared = await client.update({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerShareAccess,
        expectedRevision: renamed.revision,
        permission: {
            ...renamed.permission,
            memberGrants: [{ memberKey: 'mina@example.com', role: 'viewer' }],
        },
        auditContext: auditContext(),
    });
    const publicShare = await client.createPublicShare({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerShareAccess,
        expiresAt: '2026-07-25T00:00:00.000Z',
        auditContext: auditContext(),
    });
    await client.revokePublicShare({
        workspaceId: 'workspace-1',
        documentId: document.id,
        shareId: publicShare.share.id,
        access: ownerShareAccess,
        auditContext: auditContext(),
    });
    await client.exportDocument({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerShareAccess,
        format: 'markdown',
        auditContext: auditContext(),
    });
    const archived = await client.archive({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerShareAccess,
        expectedRevision: shared.revision,
        auditContext: auditContext(),
    });
    const restored = await client.restoreArchived({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerShareAccess,
        expectedRevision: archived.revision,
        auditContext: auditContext(),
    });
    await client.update({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerShareAccess,
        expectedRevision: restored.revision,
        position: 'zz',
        auditContext: auditContext(),
    });
    const events = memory.items().filter(({ eventType }) => typeof eventType === 'string' && eventType.startsWith('document.'));
    expect(events.map(({ eventType }) => eventType).sort()).toEqual([
        'document.archived',
        'document.created',
        'document.exported',
        'document.permission.updated',
        'document.public-link.created',
        'document.public-link.revoked',
        'document.restored',
        'document.updated',
        'document.updated',
    ]);
    /** Finds the stored event of one type. */
    const eventOf = (eventType) => events.find((event) => event.eventType === eventType);
    expect(eventOf('document.updated')).toMatchObject({
        entity: { type: 'document', id: document.id },
        action: 'updated',
        changes: [{ field: 'title', before: 'Audited page', after: 'Renamed page' }],
        metadata: { actorMemberKey: ownerShareAccess.memberKey, documentKind: 'page', documentScopeType: 'workspace' },
    });
    // A reorder alone still says what changed.
    expect(events.filter((event) => event.eventType === 'document.updated').at(-1)).toMatchObject({
        changes: [{ field: 'position', after: 'zz' }],
    });
    expect(eventOf('document.permission.updated')).toMatchObject({
        changes: [{
                field: 'permission.memberGrants',
                before: [],
                after: [{ memberKey: 'mina@example.com', role: 'viewer' }],
            }],
    });
    expect(eventOf('document.public-link.created')).toMatchObject({
        target: { type: 'document-public-link', id: publicShare.share.id },
        metadata: { shareId: publicShare.share.id, allowExport: false },
    });
    expect(eventOf('document.exported')).toMatchObject({ metadata: { format: 'markdown' } });
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(publicShare.token);
    expect(serialized).not.toContain('secret body');
    expect(serialized).not.toContain('notificationCandidates');
});
test('records a retried export after the Document changed as another export', async () => {
    const memory = createMemoryDocumentClient();
    seedOwnerAuthorization(memory);
    const client = createClient(memory, () => new Date('2026-07-18T00:00:00.000Z'), 'audit-events-table');
    /** Creates the audit context of one request key, as each retry of that request does. */
    const auditContext = (idempotencyKey) => createMutationAuditContext({
        workspaceId: 'workspace-1',
        actor: { id: ownerShareAccess.memberKey, kind: 'user', displayName: 'Owner' },
        idempotencyKey,
        request: { method: 'GET', path: '/api/documents/export', body: {} },
        source: { kind: 'api' },
        occurredAt: '2026-07-18T00:00:00.000Z',
    });
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerShareAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Exported page',
        blocks: [],
        auditContext: auditContext('create'),
    });
    /** Exports the Document under one fixed request key. */
    const exportUnderSameKey = () => client.exportDocument({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerShareAccess,
        format: 'markdown',
        auditContext: auditContext('export'),
    });
    /** Lists the stored export events. */
    const exportEvents = () => memory.items().filter(({ eventType }) => eventType === 'document.exported');
    await exportUnderSameKey();
    await exportUnderSameKey();
    expect(exportEvents()).toHaveLength(1);
    await client.update({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerShareAccess,
        expectedRevision: document.revision,
        title: 'Edited page',
        auditContext: auditContext('update'),
    });
    const rendered = await exportUnderSameKey();
    expect(rendered.content).toContain('Edited page');
    expect(exportEvents()).toHaveLength(2);
    expect(exportEvents().map(({ summary }) => summary).sort()).toEqual([
        'Exported page: Edited page',
        'Exported page: Exported page',
    ]);
});
test('advances the Document comment-window revision with each insertion', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Comment window fence',
        blocks: [],
    });
    expect(await client.getCommentWindowRevision({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
    })).toBe(0);
    await client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'First',
    });
    expect(await client.getCommentWindowRevision({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
    })).toBe(1);
    await client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Second',
    });
    expect(await client.getCommentWindowRevision({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
    })).toBe(2);
    expect(memory.items()).toContainEqual(expect.objectContaining({
        entryType: 'document-comment-window',
        documentId: document.id,
        revision: 2,
    }));
});
test('retries a comment when only the comment-window fence changed concurrently', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Comment-window retry',
        blocks: [],
    });
    memory.beforeTransaction(() => {
        memory.put({
            workspaceId: 'workspace-1',
            recordKey: `COMMENT_WINDOW#${Buffer.from(document.id, 'utf8').toString('base64url')}`,
            entryType: 'document-comment-window',
            documentId: document.id,
            revision: 1,
            updatedAt: '2026-07-18T00:00:00.000Z',
        });
        throw transactionCancellationError([
            'None',
            'None',
            'ConditionalCheckFailed',
        ]);
    });
    await expect(client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Retry this comment',
    })).resolves.toMatchObject({
        body: 'Retry this comment',
    });
    expect(await client.getCommentWindowRevision({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
    })).toBe(2);
});
test('re-reads thread participants when a concurrent reply wins the comment-window fence', async () => {
    const memory = createMemoryDocumentClient();
    let clock = Date.parse('2026-07-18T00:00:00.000Z');
    const client = createClient(memory, () => new Date(clock += 1_000), 'audit-events-table');
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Concurrent replies',
        blocks: [],
    });
    /**
     * Adds a reply to the fixed root comment of the test Document, with an audit context of its own.
     *
     * @param memberKey - Member who replies.
     * @param commentId - ID of the reply, also its idempotency key.
     * @returns The created reply.
     */
    const reply = (memberKey, commentId) => client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: { ...ownerAccess, memberKey },
        body: `Reply from ${memberKey}`,
        mentions: [],
        parentCommentId: 'root',
        commentId,
        auditContext: createMutationAuditContext({
            workspaceId: 'workspace-1',
            actor: { id: memberKey, kind: 'user', displayName: memberKey },
            idempotencyKey: commentId,
            request: { method: 'POST', path: `/api/documents/${document.id}/comments`, body: { commentId } },
            source: { kind: 'api' },
        }),
    });
    await client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Root',
        mentions: [],
        commentId: 'root',
    });
    await reply('mina@example.com', 'reply-1');
    // Ren's first reply commits after Kai read the participants and before Kai's transaction.
    memory.beforeTransaction(() => {
        memory.put({
            workspaceId: 'workspace-1',
            recordKey: `COMMENT_WINDOW#${Buffer.from(document.id, 'utf8').toString('base64url')}`,
            entryType: 'document-comment-window',
            documentId: document.id,
            revision: 3,
            updatedAt: '2026-07-18T00:00:00.000Z',
        });
        memory.put(createCommentParticipantItem('workspace-1', document.id, 'root', 'ren@example.com'));
        // Kai's transaction then fails on its own comment window condition.
    });
    await reply('kai@example.com', 'reply-2');
    const event = memory.items().find(({ eventType, metadata }) => eventType === 'document.comment.replied' &&
        typeof metadata === 'object' && metadata !== null &&
        'commentId' in metadata && metadata.commentId === 'reply-2');
    const candidates = event && typeof event.metadata === 'object' && event.metadata !== null &&
        'notificationCandidates' in event.metadata ? event.metadata.notificationCandidates : undefined;
    expect(candidates).toEqual([
        { memberKey: ownerAccess.memberKey.toLowerCase(), reason: 'reply' },
        { memberKey: 'mina@example.com', reason: 'reply' },
        { memberKey: 'ren@example.com', reason: 'reply' },
    ]);
});
test('stores at most one replaceable presence lease per Workspace member', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Presence ownership',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'content' }],
    });
    await client.heartbeatPresence({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        clientId: 'shared-client-id',
        displayName: 'Owner',
    });
    await client.heartbeatPresence({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: {
            memberKey: 'other@example.com',
            workspaceRole: 'member',
        },
        clientId: 'shared-client-id',
        displayName: 'Other user',
    });
    await client.heartbeatPresence({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        clientId: 'shared-client-id',
        displayName: 'Owner updated',
    });
    expect(memory.items().filter(({ entryType }) => entryType === 'document-presence')).toEqual(expect.arrayContaining([
        expect.objectContaining({
            userId: ownerAccess.memberKey,
            displayName: 'Owner updated',
        }),
        expect.objectContaining({
            userId: 'other@example.com',
            displayName: 'Other user',
        }),
    ]));
    expect(memory.items().filter(({ entryType }) => entryType === 'document-presence')).toHaveLength(2);
});
test('pages comments with a scope-bound opaque DynamoDB cursor', async () => {
    const memory = createMemoryDocumentClient();
    let timestamp = 0;
    const client = createClient(memory, () => new Date(Date.UTC(2026, 6, 18, 0, 0, timestamp++)));
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Comment pagination',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'content' }],
    });
    for (const body of ['First', 'Second', 'Third']) {
        await client.createComment({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerAccess,
            body,
        });
    }
    const firstPage = await client.listComments({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        limit: 2,
    });
    expect(firstPage.comments.map(({ body }) => body)).toEqual([
        'Third',
        'Second',
    ]);
    expect(firstPage.nextCursor).toBeDefined();
    if (firstPage.nextCursor === undefined) {
        throw new Error('Expected a comment pagination cursor.');
    }
    const secondPage = await client.listComments({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        limit: 2,
        cursor: firstPage.nextCursor,
    });
    expect(secondPage).toEqual({
        comments: [expect.objectContaining({ body: 'First' })],
        nextCursor: undefined,
    });
    await expect(client.listComments({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        limit: 2,
        cursor: `${firstPage.nextCursor}!`,
    })).rejects.toMatchObject({
        code: 'InvalidDocumentCursor',
        status: 400,
    });
    const otherDocument = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Other comment scope',
        blocks: [{ id: 'block-b', type: 'paragraph', text: 'other' }],
    });
    await expect(client.listComments({
        workspaceId: 'workspace-1',
        documentId: otherDocument.id,
        access: ownerAccess,
        limit: 2,
        cursor: firstPage.nextCursor,
    })).rejects.toMatchObject({
        code: 'InvalidDocumentCursor',
        status: 400,
    });
    await expect(client.listComments({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        limit: 2,
        rootCommentId: 'another-thread',
        cursor: firstPage.nextCursor,
    })).rejects.toMatchObject({
        code: 'InvalidDocumentCursor',
        status: 400,
    });
    await expect(client.listComments({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        limit: 101,
    })).rejects.toMatchObject({
        code: 'InvalidDocumentPageLimit',
        status: 400,
    });
});
test('rejects replies to a resolved Document comment thread', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Resolved thread',
        blocks: [],
    });
    const root = await client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Root',
    });
    await client.resolveComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        commentId: root.id,
        access: ownerAccess,
        resolved: true,
    });
    await expect(client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Late reply',
        parentCommentId: root.id,
    })).rejects.toMatchObject({
        code: 'DocumentCommentThreadResolved',
        status: 409,
    });
});
test('condition-checks an unresolved root when reply creation races with resolve', async () => {
    const memory = createMemoryDocumentClient();
    let raceNextReply = false;
    const proxyClient = {
        async send(command) {
            const transaction = command.input.TransactItems;
            const parentGuard = transaction
                ?.find(({ ConditionCheck }) => ConditionCheck?.ConditionExpression ===
                'resolved = :unresolved AND updatedAt = :parentUpdatedAt')
                ?.ConditionCheck;
            if (raceNextReply && parentGuard !== undefined) {
                raceNextReply = false;
                const key = parentGuard.Key;
                const storedRoot = memory.items().find(({ workspaceId, recordKey }) => workspaceId === key.workspaceId &&
                    recordKey === key.recordKey);
                if (storedRoot === undefined) {
                    throw new Error('Expected the stored root comment.');
                }
                memory.put({
                    ...storedRoot,
                    resolved: true,
                    resolvedAt: '2026-07-18T00:01:00.000Z',
                    resolvedByUserId: ownerAccess.memberKey,
                    updatedAt: '2026-07-18T00:01:00.000Z',
                });
            }
            return memory.client.send(command);
        },
    };
    const client = createClient({
        ...memory,
        client: proxyClient,
    });
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Resolve race',
        blocks: [],
    });
    const root = await client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Root',
    });
    raceNextReply = true;
    await expect(client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Racing reply',
        parentCommentId: root.id,
    })).rejects.toMatchObject({
        code: 'DocumentCommentThreadResolved',
        status: 409,
    });
    expect(memory.items().filter(({ entryType, parentCommentId }) => entryType === 'document-comment' &&
        parentCommentId === root.id)).toHaveLength(0);
});
test('reuses a deterministic comment receipt when a response-loss retry has a later timestamp', async () => {
    const memory = createMemoryDocumentClient();
    let currentTime = new Date('2026-07-18T00:00:00.000Z');
    const client = createClient(memory, () => currentTime);
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Comment retry',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'content' }],
    });
    const input = {
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Ask @alice',
        mentions: [{
                userId: 'alice@example.com',
                offset: 4,
                length: 6,
            }],
        anchor: {
            type: 'block',
            blockId: 'block-a',
        },
        commentId: 'comment-request-1',
    };
    const created = await client.createComment(input);
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'editor-1',
            operations: [{
                    type: 'delete-block',
                    operationId: 'delete-comment-anchor',
                    blockId: 'block-a',
                }],
        },
    });
    currentTime = new Date('2026-07-18T00:01:00.000Z');
    const retried = await client.createComment(input);
    expect(retried).toEqual(created);
    expect(memory.items().filter(({ entryType }) => entryType === 'document-comment')).toHaveLength(1);
    expect(memory.items()).toContainEqual(expect.objectContaining({
        commentId: input.commentId,
        entryType: 'document-comment-receipt',
    }));
});
test('normalizes relation authorship and private manager grants at the store boundary', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Private relations',
        permission: { mode: 'private', memberGrants: [] },
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'content' }],
    });
    expect(created.permission.memberGrants).toContainEqual({
        memberKey: ownerAccess.memberKey,
        role: 'manager',
    });
    await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'editor-1',
            operations: [{
                    type: 'upsert-relation',
                    operationId: 'relation-operation',
                    relation: {
                        id: 'relation-1',
                        source: { kind: 'document' },
                        target: { kind: 'project', projectId: 'project-1' },
                        createdByUserId: 'spoofed@example.com',
                        createdAt: '2000-01-01T00:00:00.000Z',
                    },
                }],
        },
    });
    const document = await client.get({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
    });
    expect(document.relations[0]).toMatchObject({
        createdByUserId: ownerAccess.memberKey,
        createdAt: '2026-07-18T00:00:00.000Z',
    });
    const updated = await client.update({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        expectedRevision: 2,
        permission: {
            mode: 'private',
            memberGrants: [{ memberKey: 'editor@example.com', role: 'editor' }],
        },
    });
    expect(updated.permission.memberGrants).toContainEqual({
        memberKey: ownerAccess.memberKey,
        role: 'manager',
    });
});
test('returns preference persistence metadata and rejects malformed nested payloads as a 400', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Preference',
        blocks: [{ id: 'block-a', type: 'paragraph', text: 'content' }],
    });
    const preference = await client.updatePreference({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        favorite: true,
        openedAt: '2026-07-18T00:00:00.000Z',
    });
    expect(preference).toMatchObject({
        documentId: created.id,
        favorite: true,
        lastOpenedAt: '2026-07-18T00:00:00.000Z',
        updatedAt: '2026-07-18T00:00:00.000Z',
        document: { id: created.id, favorite: true },
    });
    expect(() => reduceDocumentOperations({
        document: createPage(),
        elementRevisions: { 'block:block-a': 1 },
        baseRevision: 1,
        nextRevision: 2,
        operations: [{
                type: 'update-block',
                operationId: 'malformed',
                blockId: 'block-a',
                block: undefined,
            }],
    })).toThrow(expect.objectContaining({
        code: 'InvalidDocumentPayload',
        status: 400,
    }));
    await expect(client.heartbeatPresence({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: ownerAccess,
        clientId: 'client-1',
        selection: {
            type: 'text',
            blockId: 'missing-block',
            anchorOffset: 0,
            focusOffset: 0,
        },
    })).rejects.toMatchObject({
        code: 'InvalidDocumentPayload',
        status: 400,
    });
});
test('merges concurrent favorite and recent preference writes without losing either field', async () => {
    const memory = createMemoryDocumentClient();
    let holdPreferenceReads = false;
    let preferenceReadCount = 0;
    let releasePreferenceReads;
    const preferenceReadBarrier = new Promise((resolve) => {
        releasePreferenceReads = resolve;
    });
    const proxyClient = {
        async send(command) {
            const result = await memory.client.send(command);
            const key = command.input.Key;
            if (holdPreferenceReads &&
                key?.recordKey?.startsWith('PREFERENCE#')) {
                preferenceReadCount += 1;
                if (preferenceReadCount === 2) {
                    holdPreferenceReads = false;
                    releasePreferenceReads?.();
                }
                else {
                    await preferenceReadBarrier;
                }
            }
            return result;
        },
    };
    const client = createClient({
        ...memory,
        client: proxyClient,
    });
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Concurrent preference',
        blocks: [],
    });
    await client.updatePreference({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        favorite: false,
        openedAt: '2026-07-17T00:00:00.000Z',
    });
    holdPreferenceReads = true;
    await Promise.all([
        client.updatePreference({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerAccess,
            favorite: true,
        }),
        client.updatePreference({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerAccess,
            openedAt: '2026-07-18T00:00:00.000Z',
        }),
    ]);
    const projected = await client.get({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
    });
    expect(projected).toMatchObject({
        favorite: true,
        lastOpenedAt: '2026-07-18T00:00:00.000Z',
    });
    expect(memory.items().filter(({ entryType }) => entryType === 'document-recent')).toEqual([
        expect.objectContaining({
            documentId: document.id,
            favorite: true,
            lastOpenedAt: '2026-07-18T00:00:00.000Z',
        }),
    ]);
});
test('reads recent Documents from the newest-first index', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const documents = await Promise.all(['Oldest', 'Newest', 'Middle'].map((title) => client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title,
        blocks: [],
    })));
    const openedAt = [
        '2026-07-16T00:00:00.000Z',
        '2026-07-18T00:00:00.000Z',
        '2026-07-17T00:00:00.000Z',
    ];
    await Promise.all(documents.map((document, index) => client.updatePreference({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        openedAt: openedAt[index],
    })));
    const recent = await client.listRecent({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        limit: 2,
    });
    expect(recent.map(({ title }) => title)).toEqual([
        'Newest',
        'Middle',
    ]);
    expect(memory.items().filter(({ entryType }) => entryType === 'document-recent')).toHaveLength(3);
});
test('exports a private canonical document through a redacted viewer projection', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const viewerAccess = {
        memberKey: 'viewer@example.com',
        workspaceRole: 'member',
    };
    const created = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Private export',
        permission: {
            mode: 'private',
            memberGrants: [{
                    memberKey: viewerAccess.memberKey,
                    role: 'viewer',
                }],
        },
        blocks: [{
                id: 'block-a',
                type: 'paragraph',
                text: 'viewer content',
            }],
    });
    const rendered = await client.exportDocument({
        workspaceId: 'workspace-1',
        documentId: created.id,
        access: viewerAccess,
        format: 'json',
    });
    expect(JSON.parse(rendered.content)).toMatchObject({
        id: created.id,
        permission: {
            mode: 'private',
            memberGrants: [],
        },
        blocks: [{
                id: 'block-a',
                text: 'viewer content',
            }],
    });
});
test('exports the text of an HTML node as literal Markdown that imports back unchanged', () => {
    const page = createPage({
        blocks: [
            { id: 'block-1', type: 'paragraph', text: '<div>\n**literal**\n</div>' },
            { id: 'block-2', type: 'paragraph', text: '> <div>\n>     _x_ [y](z)\n> </div>\n\n**bold** stays' },
        ],
    });
    const exported = renderDocumentExport(page, 'markdown', markdownInspector).content;
    const literalBlock = '\\<div\\>\n\\*\\*literal\\*\\*\n\\<\\/div\\>';
    // The blockquote marker stays; the node's indentation becomes character references, so the
    // line cannot turn into indented code. Markdown outside the node is exported as written.
    const quotedBlock = '> \\<div\\>\n> &#32;&#32;&#32;&#32;\\_x\\_ \\[y\\]\\(z\\)\n> \\<\\/div\\>';
    expect(exported).toContain(`\n${literalBlock}\n\n${quotedBlock}\n\n**bold** stays\n`);
    expect(findMarkdownHtml(exported)).toEqual([]);
    // A Markdown viewer shows the node's text as the app does, with no emphasis or link.
    expect(readMarkdownNodeTypes(literalBlock)).toEqual(['root', 'paragraph', 'text']);
    expect(readMarkdownText(literalBlock)).toBe('<div>\n**literal**\n</div>');
    expect(readMarkdownNodeTypes(quotedBlock)).toEqual(['root', 'blockquote', 'paragraph', 'text']);
    expect(readMarkdownNodeTypes('**bold** stays')).toContain('strong');
    // Import keeps each paragraph's Markdown as written, so exporting the imported page again
    // gives the same file.
    const imported = createPage({
        blocks: [literalBlock, quotedBlock, '**bold** stays']
            .map((text, index) => ({ id: `block-${index + 1}`, type: 'paragraph', text })),
    });
    expect(renderDocumentExport(imported, 'markdown', markdownInspector).content).toBe(exported);
});
test('keeps each paragraph block\'s references, footnotes, and structure to itself in the export', () => {
    const page = createPage({
        blocks: [
            'See [guide][ref].\n\n[ref]: https://example.com/a',
            'See [guide][ref].\n\n[ref]: https://example.com/b "B & \\"t\\""',
            '[ref][] and [ref] and [![pic][img]][ref]\n\n[ref]: </c d>\n[img]: /i.png',
            'text [nodef] here',
            '[nodef]: https://example.com/leak',
            'note[^n]\n\n[^n]: first',
            'other[^n]\n\n[^n]: second',
            '1. Alpha',
            '1. Beta',
            '- a\n\n- b',
            '- item',
            '[unused]: /u',
            '  continued',
        ].map((text, index) => ({ id: `block-${index + 1}`, type: 'paragraph', text })),
    });
    const exported = renderDocumentExport(page, 'markdown', markdownInspector).content;
    // Links and images that used a definition of their block become inline and the definitions go,
    // so the first definition of a label in the file no longer wins for every block. A block that
    // held only a definition shows nothing and is left out. Footnotes get labels of their block.
    // Neighbours that Markdown would read as one block, such as two lists, get a definition between
    // them that shows nothing.
    expect(exported).toBe(BLOCK_SCOPED_EXPORT);
    const links = readMarkdownNodes(exported)
        .filter((node) => node.type === 'link' || node.type === 'image')
        .map((node) => [node.type, node.url, node.title ?? null]);
    expect(links).toEqual([
        ['link', 'https://example.com/a', null],
        ['link', 'https://example.com/b', 'B & "t"'],
        ['link', '/c d', null],
        ['link', '/c d', null],
        ['link', '/c d', null],
        ['image', '/i.png', null],
    ]);
    // A label with no definition in its block stays text, as the app shows it.
    expect(readMarkdownNodes(exported).some((node) => node.type === 'linkReference')).toBe(false);
    // Each block's footnote points at its own definition.
    expect(readMarkdownNodes(exported)
        .filter((node) => node.type === 'footnoteDefinition')
        .map((node) => node.identifier)).toEqual(['5-1', '6-1']);
    // Each block keeps its own lists: two lists numbered from 1, a loose list, and a list the
    // indented paragraph does not continue.
    const lists = readMarkdownNodes(exported).filter((node) => node.type === 'list');
    expect(lists.map((node) => [node.ordered, node.start, Array.isArray(node.children) ? node.children.length : 0]))
        .toEqual([[true, 1, 1], [true, 1, 1], [false, null, 2], [false, null, 1]]);
    expect(readMarkdownNodes(exported).at(-1)).toMatchObject({ type: 'text', value: 'continued' });
    expect(findMarkdownHtml(exported)).toEqual([]);
    // Import drops the definitions and keeps a footnote with the block that uses it
    // (web/test/documentsMarkdownImport.test.tsx imports this file into these blocks). Exporting the
    // imported page gives the same file.
    const imported = createPage({
        blocks: BLOCK_SCOPED_IMPORT
            .map((text, index) => ({ id: `block-${index + 1}`, type: 'paragraph', text })),
    });
    expect(renderDocumentExport(imported, 'markdown', markdownInspector).content).toBe(exported);
});
test('keeps table cells, CR-separated quotes, and lists around blank blocks as the app shows them in the export', () => {
    const page = createPage({
        blocks: [
            { id: 'block-1', type: 'paragraph', text: '| A | B |\n| - | - |\n| [guide][ref] | x |\n\n[ref]: </a|b> "T | U"' },
            { id: 'block-2', type: 'paragraph', text: '> <div>\r> note\r> </div>' },
            { id: 'block-3', type: 'paragraph', text: '1. Alpha' },
            { id: 'block-4', type: 'checklist', items: [] },
            { id: 'block-5', type: 'paragraph', text: '  ' },
            { id: 'block-6', type: 'paragraph', text: '1. Beta' },
        ],
    });
    const exported = renderDocumentExport(page, 'markdown', markdownInspector).content;
    const nodes = readMarkdownNodes(exported);
    // The expanded link keeps its cell: the table still has two cells per row, and the link its target.
    const rows = nodes.filter((node) => node.type === 'tableRow');
    expect(rows.map((row) => Array.isArray(row.children) ? row.children.length : 0)).toEqual([2, 2]);
    expect(nodes.filter((node) => node.type === 'link').map((node) => [node.url, node.title]))
        .toEqual([['/a|b', 'T | U']]);
    // Only the HTML of the quote is escaped; each line stays in the quote.
    const quote = nodes.find((node) => node.type === 'blockquote');
    expect(quote).toBeDefined();
    expect(findMarkdownHtml(exported)).toEqual([]);
    expect(exported).toContain('\r> ');
    // The blank checklist and paragraph are left out, so the two lists still start at 1 apart.
    const lists = nodes.filter((node) => node.type === 'list');
    expect(lists.map((node) => [node.start, Array.isArray(node.children) ? node.children.length : 0]))
        .toEqual([[1, 1], [1, 1]]);
});
test('rewrites references and footnotes whose labels hold character references in the export', () => {
    const page = createPage({
        blocks: [{
                id: 'block-1',
                type: 'paragraph',
                text: 'See [x][a&amp;b] and [y][] B[^c&amp;d]\n\n[a&amp;b]: /u\n[y]: /v\n\n[^c&amp;d]: note',
            }],
    });
    const exported = renderDocumentExport(page, 'markdown', markdownInspector).content;
    expect(exported).toStartWith('# Document\n\nSee [x](</u>) and [y](</v>) B[^1-1]\n');
    expect(exported).toEndWith('\n[^1-1]: note\n');
    const nodes = readMarkdownNodes(exported);
    expect(nodes.filter((node) => node.type === 'link').map((node) => node.url)).toEqual(['/u', '/v']);
    expect(nodes.filter((node) => node.type === 'definition')).toEqual([]);
});
test('writes references as plain text when rewriting them would grow the export past the limit', () => {
    const destination = `https://example.com/${'a'.repeat(45_000)}`;
    const text = `${Array.from({ length: 490 }, () => '[r]').join(' ')}\n\n[r]: ${destination}`;
    const page = createPage({
        blocks: [
            { id: 'block-1', type: 'paragraph', text },
            { id: 'block-2', type: 'paragraph', text: 'See [guide][g].\n\n[g]: https://example.com/g' },
        ],
    });
    const exported = renderDocumentExport(page, 'markdown', markdownInspector).content;
    // 490 inline copies of the destination would be over 22 MB; the paragraph stays as written text.
    expect(exported.length).toBeLessThan(200_000);
    expect(exported).toContain('\\[r\\] \\[r\\]');
    // The other paragraph's reference is still rewritten.
    expect(exported).toContain('See [guide](<https://example.com/g>).');
});
test('writes blocks nested in a paragraph list, quote, or footnote as they are', () => {
    const page = createPage({
        blocks: NESTED_BLOCK_PARAGRAPHS
            .map((text, index) => ({ id: `block-${index + 1}`, type: 'paragraph', text })),
    });
    // web/test/documentsMarkdownImport.test.tsx imports this file back into the same paragraphs.
    expect(renderDocumentExport(page, 'markdown', markdownInspector).content).toBe(NESTED_BLOCK_EXPORT);
});
/** Paragraphs that nest a fence, a heading, a divider, or a table in a list, quote, or footnote. */
const NESTED_BLOCK_PARAGRAPHS = [
    '- parent\n\n  ```js\n  child()\n  ```',
    '1. step\n\n   # Heading in item\n\n   ---',
    '- item\n\n  | A | B |\n  | - | - |\n  | 1 | 2 |',
    '> quote\n>\n> | A | B |\n> | - | - |\n> | 1 | 2 |',
    'Note[^n]\n\n[^n]: first\n\n    ```js\n    code()\n    ```',
];
/** Markdown export of {@link NESTED_BLOCK_PARAGRAPHS}; the web import test reads it too. */
const NESTED_BLOCK_EXPORT = [
    '# Document',
    ...NESTED_BLOCK_PARAGRAPHS.slice(0, -1),
    // The footnote gets the label of its block.
    'Note[^5-1]\n\n[^5-1]: first\n\n    ```js\n    code()\n    ```',
].join('\n\n') + '\n';
test('leaves code in a paragraph list or quote as written when references and footnotes are rewritten', () => {
    const text = [
        '- item [x][r] and a note[^n]',
        '',
        '  ~~~',
        '  [x][r] [^n] <b>',
        '  ~~~',
        '',
        '      [x][r] [^n] indented',
        '',
        '> ```',
        '> [x][r] [^n] [^z]',
        '> ```',
        '>',
        '>     [x][r] `[^n]`',
        '',
        '[r]: https://example.com/r',
        '',
        '[^n]: note',
    ].join('\n');
    const page = createPage({ blocks: [{ id: 'block-1', type: 'paragraph', text }] });
    const exported = renderDocumentExport(page, 'markdown', markdownInspector).content;
    expect(exported).toBe([
        '# Document',
        '',
        '- item [x](<https://example.com/r>) and a note[^1-1]',
        '',
        '  ~~~',
        '  [x][r] [^n] <b>',
        '  ~~~',
        '',
        '      [x][r] [^n] indented',
        '',
        '> ```',
        '> [x][r] [^n] [^z]',
        '> ```',
        '>',
        '>     [x][r] `[^n]`',
        // The removed definition leaves its blank lines.
        '',
        '',
        '',
        '[^1-1]: note',
        '',
    ].join('\n'));
});
test('writes native blocks so that their Markdown renders the text the page shows', () => {
    const page = createPage({
        title: 'Plan #',
        blocks: [
            { id: 'block-1', type: 'heading', level: 1, text: 'Price &amp; ~~sale~~ for C# a\\b #' },
            {
                id: 'block-2',
                type: 'checklist',
                items: [
                    { id: 'item-1', text: 'Read [Setup](/documents/doc-1) first', checked: false },
                    { id: 'item-2', text: 'See https://example.com/x', checked: true },
                    { id: 'item-3', text: '**not bold** & `not code` <b> C:\\dir\\', checked: false },
                ],
            },
            {
                id: 'block-3',
                type: 'table',
                columns: ['A', 'B | C'],
                rows: [
                    {
                        id: 'row-1',
                        cells: [
                            { id: 'cell-1', text: '[Setup](/documents/doc-1)' },
                            { id: 'cell-2', text: 'line\nbreak' },
                        ],
                    },
                    { id: 'row-2', cells: [{ id: 'cell-3', text: '~x~' }, { id: 'cell-4', text: 'a\\b|c' }] },
                ],
            },
            { id: 'block-4', type: 'embed', url: 'https://example.com/g', title: 'Guide &amp; ~more~' },
        ],
    });
    // web/test/documentsMarkdownImport.test.tsx imports this file back into the same blocks.
    expect(renderDocumentExport(page, 'markdown', markdownInspector).content).toBe(NATIVE_BLOCK_EXPORT);
});
/** Markdown export of the native blocks above; the web import test reads it too. */
const NATIVE_BLOCK_EXPORT = [
    '# Plan \\#',
    '## Price \\&amp; \\~\\~sale\\~\\~ for C# a\\\\b \\#',
    [
        '- [ ] Read [Setup](/documents/doc-1) first',
        '- [x] See https://example.com/x',
        '- [ ] \\*\\*not bold\\*\\* \\& \\`not code\\` \\<b\\> C:\\\\dir\\\\',
    ].join('\n'),
    [
        '| A | B \\| C |',
        '| --- | --- |',
        '| [Setup](/documents/doc-1) | line<br>break |',
        '| \\~x\\~ | a\\\\b\\|c |',
    ].join('\n'),
    '[Guide \\&amp; \\~more\\~](https://example.com/g)',
].join('\n\n') + '\n';
test('writes a paragraph shaped like a native block with a footnote or reference as it is', () => {
    const page = createPage({
        blocks: REFERENCING_NATIVE_PARAGRAPHS
            .map((text, index) => ({ id: `block-${index + 1}`, type: 'paragraph', text })),
    });
    // web/test/documentsMarkdownImport.test.tsx imports this file back into the same paragraphs.
    expect(renderDocumentExport(page, 'markdown', markdownInspector).content).toBe(REFERENCING_NATIVE_EXPORT);
});
/**
 * Paragraphs that read as a checklist, a table, a heading, or an embed, with a footnote reference
 * or a reference link whose definition is a block of its own.
 */
const REFERENCING_NATIVE_PARAGRAPHS = [
    '- [ ] task[^n]\n\n[^n]: explanation',
    '| A | B |\n| - | - |\n| 1[^n] | 2 |\n\n[^n]: cell note',
    '# Heading[^n]\n\n[^n]: heading note',
    '[Guide[^n]](https://example.com/g)\n\n[^n]: link note',
    '- [ ] see [guide][g]\n\n[g]: https://example.com/g',
];
/** Markdown export of {@link REFERENCING_NATIVE_PARAGRAPHS}; the web import test reads it too. */
const REFERENCING_NATIVE_EXPORT = [
    '# Document',
    '- [ ] task[^1-1]\n\n[^1-1]: explanation',
    '| A | B |\n| - | - |\n| 1[^2-1] | 2 |\n\n[^2-1]: cell note',
    '# Heading[^3-1]\n\n[^3-1]: heading note',
    '[Guide[^4-1]](https://example.com/g)\n\n[^4-1]: link note',
    '- [ ] see [guide](<https://example.com/g>)',
].join('\n\n') + '\n';
test('writes a task list nested in a paragraph list as it is, apart from a checklist block', () => {
    const page = createPage({
        blocks: [
            { id: 'block-1', type: 'paragraph', text: '- parent\n\n  - [ ] child\n  - [x] done' },
            {
                id: 'block-2',
                type: 'checklist',
                items: [
                    { id: 'item-1', text: 'top', checked: false },
                    { id: 'item-2', text: 'finished', checked: true },
                ],
            },
        ],
    });
    // web/test/documentsMarkdownImport.test.tsx imports this file back into the same two blocks.
    expect(renderDocumentExport(page, 'markdown', markdownInspector).content).toBe('# Document\n\n- parent\n\n  - [ ] child\n  - [x] done\n\n[mukuroji-block-boundary]: #\n\n- [ ] top\n- [x] finished\n');
});
test('keeps a literal footnote token from naming the footnote another block gets in the export', () => {
    const page = createPage({
        blocks: [
            'See[^2-1]',
            'Note[^n]\n\n[^n]: detail',
            'Link [^2-1](https://example.com/x) and \\[^2-1] and `[^2-1]`',
        ].map((text, index) => ({ id: `block-${index + 1}`, type: 'paragraph', text })),
    });
    const exported = renderDocumentExport(page, 'markdown', markdownInspector).content;
    // The second block's footnote is renamed to `2-1`; the literal `[^2-1]` of the other blocks has
    // its `^` escaped, so it stays text and does not point at that footnote.
    expect(exported).toBe([
        '# Document',
        'See[\\^2-1]',
        'Note[^2-1]',
        '[^2-1]: detail',
        'Link [\\^2-1](https://example.com/x) and \\[^2-1] and `[^2-1]`',
    ].join('\n\n') + '\n');
    const nodes = readMarkdownNodes(exported);
    expect(nodes.filter((node) => node.type === 'footnoteReference').map((node) => node.identifier))
        .toEqual(['2-1']);
    expect(nodes.filter((node) => node.type === 'link').map((node) => node.url)).toEqual(['https://example.com/x']);
    expect(nodes.find((node) => node.type === 'text' && node.value === 'See[^2-1]')).toBeDefined();
    // Exporting the exported text again gives the same file.
    const reexported = createPage({
        blocks: ['See[\\^2-1]', 'Note[^2-1]\n\n[^2-1]: detail', 'Link [\\^2-1](https://example.com/x) and \\[^2-1] and `[^2-1]`']
            .map((text, index) => ({ id: `block-${index + 1}`, type: 'paragraph', text })),
    });
    expect(renderDocumentExport(reexported, 'markdown', markdownInspector).content).toBe(exported);
});
/** Markdown export of the page in the block-scoped export test; the web import test reads it too. */
const BLOCK_SCOPED_EXPORT = [
    '# Document',
    'See [guide](<https://example.com/a>).',
    'See [guide](<https://example.com/b> "B \\& \\"t\\"").',
    '[ref](</c d>) and [ref](</c d>) and [![pic](</i.png>)](</c d>)',
    'text [nodef] here',
    'note[^5-1]\n\n[^5-1]: first',
    'other[^6-1]\n\n[^6-1]: second',
    '1. Alpha',
    '[mukuroji-block-boundary]: #',
    '1. Beta',
    '- a\n\n- b',
    '[mukuroji-block-boundary]: #',
    '- item',
    '[mukuroji-block-boundary]: #',
    '  continued',
].join('\n\n') + '\n';
/** Paragraph blocks the web import makes from {@link BLOCK_SCOPED_EXPORT}. */
const BLOCK_SCOPED_IMPORT = [
    'See [guide](<https://example.com/a>).',
    'See [guide](<https://example.com/b> "B \\& \\"t\\"").',
    '[ref](</c d>) and [ref](</c d>) and [![pic](</i.png>)](</c d>)',
    'text [nodef] here',
    'note[^5-1]\n\n[^5-1]: first',
    'other[^6-1]\n\n[^6-1]: second',
    '1. Alpha',
    '1. Beta',
    '- a\n\n- b',
    '- item',
    '  continued',
];
/**
 * Lists every node of parsed Markdown, outermost first.
 *
 * @param markdown - Markdown text.
 * @returns The nodes with their fields, depth first.
 */
function readMarkdownNodes(markdown) {
    const nodes = [];
    const pending = [fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })];
    while (pending.length > 0) {
        const node = pending.shift();
        if (typeof node !== 'object' || node === null)
            continue;
        nodes.push(Object.fromEntries(Object.entries(node)));
        if ('children' in node && Array.isArray(node.children))
            pending.unshift(...node.children);
    }
    return nodes;
}
/**
 * Lists the distinct node types of parsed Markdown, outermost first.
 *
 * @param markdown - Markdown text.
 * @returns Node types in the order they are first met, depth first.
 */
function readMarkdownNodeTypes(markdown) {
    const types = new Set();
    const pending = [fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })];
    while (pending.length > 0) {
        const node = pending.shift();
        if (typeof node !== 'object' || node === null || !('type' in node))
            continue;
        types.add(String(node.type));
        if ('children' in node && Array.isArray(node.children))
            pending.push(...node.children);
    }
    return [...types];
}
/**
 * Joins the text a Markdown viewer shows for parsed Markdown.
 *
 * @param markdown - Markdown text.
 * @returns The concatenated values of the text nodes.
 */
function readMarkdownText(markdown) {
    let text = '';
    const pending = [fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })];
    while (pending.length > 0) {
        const node = pending.shift();
        if (typeof node !== 'object' || node === null)
            continue;
        if ('type' in node && node.type === 'text' && 'value' in node)
            text += String(node.value);
        if ('children' in node && Array.isArray(node.children))
            pending.unshift(...node.children);
    }
    return text;
}
/**
 * Lists the raw HTML a CommonMark and GFM renderer finds in Markdown.
 *
 * @param markdown - Markdown text.
 * @returns The source of every HTML block and inline HTML node.
 */
function findMarkdownHtml(markdown) {
    const found = [];
    const pending = [fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })];
    while (pending.length > 0) {
        const node = pending.pop();
        if (typeof node !== 'object' || node === null)
            continue;
        if ('type' in node && node.type === 'html' && 'value' in node)
            found.push(String(node.value));
        if ('children' in node && Array.isArray(node.children))
            pending.push(...node.children);
    }
    return found;
}
test('renders escaped Markdown/JSON/SVG and validates unsafe or oversized payloads', () => {
    const page = createPage({
        title: 'Export / document',
        blocks: [
            { id: 'block-a', type: 'paragraph', text: '<script>alert(1)</script>' },
            { id: 'block-m', type: 'paragraph', text: '**bold** and \\*literal\\*' },
            { id: 'block-q', type: 'paragraph', text: '> quoted <b>tag</b> and `a<b>c` and <https://example.com>' },
            { id: 'block-f', type: 'paragraph', text: '```html\n<div>kept</div>\n```' },
            { id: 'block-e', type: 'paragraph', text: 'already \\<div> and \\\\<span>' },
            { id: 'block-t', type: 'paragraph', text: '\\`<img src=x onerror=alert(1)>`' },
            { id: 'block-u', type: 'paragraph', text: 'run \\``<b>`' },
            { id: 'block-v', type: 'paragraph', text: '```a`b\n<img src=x onerror=alert(1)>' },
            { id: 'block-w', type: 'paragraph', text: '```\n``` <b>\n<i>still code</i>\n```' },
            { id: 'block-x', type: 'paragraph', text: 'span `first\n<b>bold</b>\nlast` end' },
            { id: 'block-d', type: 'paragraph', text: 'span `first\n<div>\nlast` end' },
            { id: 'block-y', type: 'paragraph', text: '<div>\n<span>inner</span>\n</div>' },
            { id: 'block-z', type: 'paragraph', text: '<div>\n\\<i>raw</i>' },
            { id: 'block-l', type: 'paragraph', text: '> - item <img src=x onerror=alert(1)> <!-- note -->' },
            { id: 'block-g', type: 'paragraph', text: '| a |\n| - |\n| <b>x</b> `<c>` |' },
            { id: 'block-o1', type: 'paragraph', text: '```' },
            { id: 'block-o2', type: 'paragraph', text: '```\n<img src=x onerror=alert(1)>' },
            { id: 'block-n1', type: 'paragraph', text: '- ```' },
            { id: 'block-n2', type: 'paragraph', text: '  ```\n  <img src=x onerror=alert(2)>' },
            { id: 'block-h', type: 'heading', level: 1, text: 'After' },
            {
                id: 'block-b',
                type: 'table',
                columns: ['A|B'],
                rows: [{ id: 'row-1', cells: [{ id: 'cell-1', text: 'x|y' }] }],
            },
        ],
    });
    const markdown = renderDocumentExport(page, 'markdown', markdownInspector);
    const json = renderDocumentExport(page, 'json', markdownInspector);
    expect(markdown.fileName).toBe('Export - document.md');
    expect(markdown.content).toContain('\\<script\\>alert\\(1\\)\\<\\/script\\>');
    // Only the text of raw HTML is escaped, every Markdown character of it, so it stays literal as
    // in the app: the blockquote marker, an autolink, and code keep their text.
    expect(markdown.content).toContain('\n> quoted \\<b\\>tag\\<\\/b\\> and `a<b>c` and <https://example.com>\n');
    expect(markdown.content).toContain('\n```html\n<div>kept</div>\n```\n');
    // An escaped `<` stays as written; after an escaped backslash, `<` still starts HTML.
    expect(markdown.content).toContain('\nalready \\<div> and \\\\\\<span\\>\n');
    // A backslash-escaped backtick opens no code span, so the HTML after it is still escaped; the
    // rest of an escaped run can open one.
    expect(markdown.content).toContain('\n\\`\\<img src\\=x onerror\\=alert\\(1\\)\\>`\n');
    expect(markdown.content).toContain('\nrun \\``<b>`\n');
    // A backtick in a backtick fence's info string makes the line text, not a fence, so the HTML
    // after it is escaped; only a bare marker line closes a fence.
    expect(markdown.content).toContain('\n```a`b\n\\<img src\\=x onerror\\=alert\\(1\\)\\>\n');
    expect(markdown.content).toContain('\n```\n``` <b>\n<i>still code</i>\n```\n');
    // A code span may cross lines; its content stays as written. A `<div>` line is different: it
    // starts an HTML block that interrupts the paragraph and takes the next line, so there is no
    // code span to keep.
    expect(markdown.content).toContain('\nspan `first\n<b>bold</b>\nlast` end\n');
    expect(markdown.content).toContain('\nspan `first\n\\<div\\>\nlast\\` end\n');
    // Every tag of an HTML block is escaped. A backslash inside the block is the block's literal
    // text, as the app shows it, so it is escaped as well.
    expect(markdown.content).toContain('\n\\<div\\>\n\\<span\\>inner\\<\\/span\\>\n\\<\\/div\\>\n');
    expect(markdown.content).toContain('\n\\<div\\>\n\\\\\\<i\\>raw\\<\\/i\\>\n');
    expect(markdown.content).toContain('\n> - item \\<img src\\=x onerror\\=alert\\(1\\)\\> \\<\\!\\-\\- note \\-\\-\\>\n');
    expect(markdown.content).toContain('\n| \\<b\\>x\\<\\/b\\> `<c>` |\n');
    // A fence left open is closed inside its own paragraph, so it cannot pair with the next one.
    expect(markdown.content).toContain('\n```\n```\n\n```\n<img src=x onerror=alert(1)>\n```\n');
    // An indented paragraph after a list would continue the list item and close its open fence once
    // joined, so a definition that shows nothing is written between them. The paragraph then stays
    // the fenced code it is in the app, and its `<img>` stays code.
    expect(markdown.content).toContain('\n- ```\n\n[mukuroji-block-boundary]: #\n\n  ```\n  <img src=x onerror=alert(2)>\n```\n');
    expect(markdown.content).toContain('\n## After\n');
    // The exported file has no raw HTML for any Markdown renderer.
    expect(findMarkdownHtml(markdown.content)).toEqual([]);
    // Paragraph text is Markdown, so it is exported as written and imports back unchanged.
    expect(markdown.content).toContain('\n**bold** and \\*literal\\*\n');
    expect(markdown.content).toContain('A\\|B');
    expect(JSON.parse(json.content)).toMatchObject({ id: page.id, revision: 1 });
    const fencedCode = renderDocumentExport(createPage({
        blocks: [{
                id: 'block-code',
                type: 'code',
                language: 'typescript',
                code: 'const marker = "```"\n```\n<img src=x onerror=alert(1)>',
            }],
    }), 'markdown', markdownInspector);
    expect(fencedCode.content).toContain('````typescript\n');
    expect(fencedCode.content).toContain('\n````\n');
    expect(() => validateDocumentPayload(createPage({
        blocks: [{
                id: 'block-code',
                type: 'code',
                language: 'typescript\n```\n<img src=x onerror=alert(1)>',
                code: 'unsafe info string',
            }],
    }))).toThrow(expect.objectContaining({
        code: 'InvalidDocumentCodeLanguage',
    }));
    const legacyPublicPage = {
        kind: 'page',
        title: 'Legacy public page',
        updatedAt: '2026-07-18T00:00:00.000Z',
        blocks: [{
                id: 'block-code',
                type: 'code',
                language: 'typescript\n```\n<img src=x onerror=alert(1)>',
                code: 'legacy ``` source',
            }],
    };
    const legacyPublicMarkdown = renderPublicDocumentExport(legacyPublicPage, 'markdown', markdownInspector);
    expect(legacyPublicMarkdown.content).toContain('````\nlegacy ``` source\n````');
    expect(legacyPublicMarkdown.content).not.toContain('<img src=x onerror=alert(1)>');
    const whiteboard = createWhiteboard();
    const svg = renderDocumentExport(whiteboard, 'svg', markdownInspector);
    expect(svg.content).toContain('&lt;unsafe&gt;');
    expect(svg.content).not.toContain('<unsafe>');
    whiteboard.whiteboard.objects.push({
        id: 'work-item-card-1',
        type: 'work-item',
        workItemId: 'team/team-a/issue/authenticated-work-item-id',
        bounds: { x: 140, y: 20, width: 100, height: 80 },
        zIndex: 2,
    });
    expect(renderDocumentExport(whiteboard, 'svg', markdownInspector).content).toContain('Work item: team/team-a/issue/authenticated-work-item-id');
    expect(() => validateDocumentPayload(createPage({
        blocks: [{
                id: 'block-a',
                type: 'embed',
                url: 'javascript:alert(1)',
            }],
    }))).toThrow(expect.objectContaining({ code: 'InvalidDocumentUrl' }));
    const missingBounds = createWhiteboard();
    missingBounds.whiteboard.objects[0].bounds =
        {};
    expect(() => validateDocumentPayload(missingBounds)).toThrow(expect.objectContaining({
        code: 'InvalidWhiteboardBounds',
    }));
    const invalidChecklist = createPage({
        blocks: [{
                id: 'block-checklist',
                type: 'checklist',
                items: [{
                        id: 'item-a',
                        text: 'unchecked',
                        checked: undefined,
                    }],
            }],
    });
    expect(() => validateDocumentPayload(invalidChecklist)).toThrow(expect.objectContaining({
        code: 'InvalidDocumentBlock',
    }));
    const invalidDiagram = createPage({
        blocks: [{
                id: 'block-diagram',
                type: 'diagram',
                format: 'html',
                source: 'unsafe',
            }],
    });
    expect(() => validateDocumentPayload(invalidDiagram)).toThrow(expect.objectContaining({
        code: 'InvalidDocumentBlock',
    }));
    const invalidShape = createWhiteboard();
    invalidShape.whiteboard.objects = [{
            id: 'shape-a',
            type: 'shape',
            shape: 'hexagon',
            bounds: {
                x: 0,
                y: 0,
                width: 100,
                height: 100,
            },
            zIndex: 1,
        }];
    expect(() => validateDocumentPayload(invalidShape)).toThrow(expect.objectContaining({
        code: 'InvalidWhiteboardObject',
    }));
    const invalidConnector = createWhiteboard();
    invalidConnector.whiteboard.connectors = [{
            id: 'connector-a',
            from: {
                objectId: 'object-1',
                anchor: 'diagonal',
            },
            to: { objectId: 'object-1' },
            lineStyle: 'dotted',
        }];
    expect(() => validateDocumentPayload(invalidConnector)).toThrow(expect.objectContaining({
        code: 'InvalidWhiteboardConnector',
    }));
    invalidConnector.whiteboard.connectors[0].from =
        { objectId: 'object-1' };
    expect(() => validateDocumentPayload(invalidConnector)).toThrow(expect.objectContaining({
        code: 'InvalidWhiteboardConnector',
    }));
    const oversized = createPage({
        blocks: [{
                id: 'block-a',
                type: 'paragraph',
                text: 'x'.repeat(DOCUMENT_MAX_ITEM_BYTES),
            }],
    });
    expect(() => validateDocumentPayload(oversized)).toThrow(expect.objectContaining({
        code: expect.stringMatching(/DocumentPayloadTooLarge|InvalidDocumentText/u),
    }));
});
test('keeps compact search access current across mutations and fails closed for stale ACL or archived ancestors', async () => {
    const memory = createMemoryDocumentClient();
    let currentTime = new Date('2026-07-18T00:00:00.000Z');
    const client = createClient(memory, () => currentTime);
    const viewerAccess = {
        memberKey: 'viewer@example.com',
        workspaceRole: 'member',
    };
    const folder = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'folder',
        scope: { type: 'workspace' },
        title: 'Search access folder',
    });
    const child = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        parentId: folder.id,
        title: 'Search access child',
        blocks: [{
                id: 'block-a',
                type: 'paragraph',
                text: 'original',
            }],
    });
    const compactRow = memory.items().find(({ entryType, documentId }) => entryType ===
        'document-search-access' &&
        documentId === child.id);
    expect(compactRow).toMatchObject({
        revision: 1,
        updatedAt: child.updatedAt,
        parentId: folder.id,
        permission: {
            mode: 'inherit',
        },
    });
    expect(compactRow !== undefined &&
        'document' in compactRow).toBeFalse();
    expect(compactRow !== undefined &&
        'blocks' in compactRow).toBeFalse();
    memory.clearReadKeys();
    await expect(client.resolveSearchAccess({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: viewerAccess,
        expectedRevision: child.revision,
        expectedUpdatedAt: child.updatedAt,
    })).resolves.toMatchObject({
        scope: { type: 'workspace' },
        revision: 1,
        body: 'original',
    });
    expect(memory
        .readKeys()
        .map(({ recordKey }) => recordKey)).toEqual([
        expect.stringMatching(/^SEARCH_ACCESS#/u),
        expect.stringMatching(/^SEARCH_ACCESS#/u),
        expect.stringMatching(/^SEARCH_BODY#/u),
    ]);
    currentTime =
        new Date('2026-07-18T01:00:00.000Z');
    const applied = await client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: ownerAccess,
        input: {
            baseRevision: 1,
            clientId: 'editor-1',
            operations: [{
                    type: 'update-block',
                    operationId: 'operation-1',
                    blockId: 'block-a',
                    block: {
                        id: 'block-a',
                        type: 'paragraph',
                        text: 'edited',
                    },
                }],
        },
    });
    expect(applied).toMatchObject({
        revision: 2,
        updatedAt: '2026-07-18T01:00:00.000Z',
    });
    currentTime =
        new Date('2026-07-18T02:00:00.000Z');
    const archivedFolder = await client.archive({
        workspaceId: 'workspace-1',
        documentId: folder.id,
        access: ownerAccess,
        expectedRevision: 1,
    });
    await expect(client.resolveSearchAccess({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: viewerAccess,
        expectedRevision: applied.revision,
        expectedUpdatedAt: applied.updatedAt,
    })).resolves.toBeUndefined();
    currentTime =
        new Date('2026-07-18T03:00:00.000Z');
    await client.restoreArchived({
        workspaceId: 'workspace-1',
        documentId: folder.id,
        access: ownerAccess,
        expectedRevision: archivedFolder.revision,
    });
    await expect(client.resolveSearchAccess({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: viewerAccess,
        expectedRevision: applied.revision,
        expectedUpdatedAt: applied.updatedAt,
    })).resolves.toMatchObject({
        revision: 2,
    });
    currentTime =
        new Date('2026-07-18T04:00:00.000Z');
    const restored = await client.restoreVersion({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: ownerAccess,
        versionId: `${child.id}:1`,
        expectedRevision: applied.revision,
        validateRelationTargets: async () => undefined,
    });
    expect(restored).toMatchObject({
        revision: 3,
        blocks: [{
                id: 'block-a',
                text: 'original',
            }],
    });
    await expect(client.resolveSearchAccess({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: viewerAccess,
        expectedRevision: applied.revision,
        expectedUpdatedAt: applied.updatedAt,
    })).resolves.toBeUndefined();
    currentTime =
        new Date('2026-07-18T05:00:00.000Z');
    const privateChild = await client.update({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: ownerAccess,
        expectedRevision: restored.revision,
        permission: {
            mode: 'private',
            memberGrants: [{
                    memberKey: ownerAccess.memberKey,
                    role: 'manager',
                }],
        },
    });
    await expect(client.resolveSearchAccess({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: viewerAccess,
        expectedRevision: restored.revision,
        expectedUpdatedAt: restored.updatedAt,
    })).resolves.toBeUndefined();
    await expect(client.resolveSearchAccess({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: viewerAccess,
        expectedRevision: privateChild.revision,
        expectedUpdatedAt: privateChild.updatedAt,
    })).resolves.toBeUndefined();
    await expect(client.resolveSearchAccess({
        workspaceId: 'workspace-1',
        documentId: child.id,
        access: ownerAccess,
        expectedRevision: privateChild.revision,
        expectedUpdatedAt: privateChild.updatedAt,
    })).resolves.toMatchObject({
        revision: 4,
        updatedAt: '2026-07-18T05:00:00.000Z',
    });
});
test('returns the compressed full search body while sharing ancestor ACL reads across candidates', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const viewerAccess = {
        memberKey: 'viewer@example.com',
        workspaceRole: 'member',
    };
    const tailKeyword = 'tail-keyword';
    const bodyParts = [
        ...Array.from({ length: 6 }, () => 'x'.repeat(50_000)),
        `${'x'.repeat(44_000)} ${tailKeyword}`,
    ];
    const fullBody = bodyParts.join('\n');
    expect(Buffer.byteLength(fullBody, 'utf8')).toBeGreaterThan(330_000);
    const folder = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'folder',
        scope: { type: 'workspace' },
        title: 'Shared search ancestor',
    });
    const first = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        parentId: folder.id,
        title: 'First search child',
        blocks: bodyParts.map((text, index) => ({
            id: `block-first-${index}`,
            type: 'paragraph',
            text,
        })),
    });
    const second = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        parentId: folder.id,
        title: 'Second search child',
        blocks: [{
                id: 'block-second',
                type: 'paragraph',
                text: 'Sibling body',
            }],
    });
    const bodyRow = memory.items().find(({ entryType, documentId }) => entryType ===
        'document-search-body' &&
        documentId === first.id);
    expect(bodyRow).toMatchObject({
        revision: first.revision,
        updatedAt: first.updatedAt,
        bodyEncoding: 'gzip',
    });
    expect(bodyRow?.bodyGzip).toBeInstanceOf(Uint8Array);
    expect(bodyRow !== undefined &&
        'body' in bodyRow).toBeFalse();
    const readContext = createDocumentSearchAccessReadContext();
    memory.clearReadKeys();
    const [firstAccess, secondAccess] = await Promise.all([
        client.resolveSearchAccess({
            workspaceId: 'workspace-1',
            documentId: first.id,
            access: viewerAccess,
            expectedRevision: first.revision,
            expectedUpdatedAt: first.updatedAt,
            readContext,
        }),
        client.resolveSearchAccess({
            workspaceId: 'workspace-1',
            documentId: second.id,
            access: viewerAccess,
            expectedRevision: second.revision,
            expectedUpdatedAt: second.updatedAt,
            readContext,
        }),
    ]);
    expect(firstAccess?.body).toBe(fullBody);
    expect(firstAccess?.body).toContain(tailKeyword);
    expect(secondAccess?.body).toBe('Sibling body');
    const recordKeys = memory
        .readKeys()
        .map(({ recordKey }) => recordKey);
    expect(recordKeys.filter((recordKey) => recordKey?.startsWith('SEARCH_ACCESS#'))).toHaveLength(3);
    expect(recordKeys.filter((recordKey) => recordKey?.startsWith('SEARCH_BODY#'))).toHaveLength(2);
    expect(recordKeys.some((recordKey) => recordKey?.startsWith('DOCUMENT#'))).toBeFalse();
    if (bodyRow === undefined) {
        throw new Error('Expected the full search body projection.');
    }
    memory.put({
        ...bodyRow,
        bodyGzip: new Uint8Array([1, 2, 3]),
    });
    await expect(client.resolveSearchAccess({
        workspaceId: 'workspace-1',
        documentId: first.id,
        access: viewerAccess,
        expectedRevision: first.revision,
        expectedUpdatedAt: first.updatedAt,
        readContext: createDocumentSearchAccessReadContext(),
    })).resolves.toBeUndefined();
});
test('finds private Documents that would lose their only active non-guest manager', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const targetOnly = createPage({
        id: 'target-only',
        permission: {
            mode: 'private',
            memberGrants: [{
                    memberKey: 'target@example.com',
                    role: 'manager',
                }, {
                    memberKey: 'guest@example.com',
                    role: 'manager',
                }],
        },
    });
    const transferred = createPage({
        id: 'transferred',
        permission: {
            mode: 'private',
            memberGrants: [{
                    memberKey: 'target@example.com',
                    role: 'manager',
                }, {
                    memberKey: 'replacement@example.com',
                    role: 'manager',
                }],
        },
    });
    const inherited = createPage({
        id: 'inherited',
        permission: {
            mode: 'inherit',
            memberGrants: [{
                    memberKey: 'target@example.com',
                    role: 'manager',
                }],
        },
    });
    for (const document of [
        targetOnly,
        transferred,
        inherited,
    ]) {
        memory.put({
            workspaceId: 'workspace-1',
            recordKey: `SEARCH_ACCESS#${Buffer.from(document.id, 'utf8').toString('base64url')}`,
            entryType: 'document-search-access',
            documentId: document.id,
            revision: document.revision,
            scope: document.scope,
            permission: document.permission,
            updatedAt: document.updatedAt,
        });
    }
    memory.put({
        workspaceId: 'workspace-1',
        recordKey: 'DOCUMENT_AUTHORIZATION_REVISION',
        entryType: 'document-authorization-revision',
        revision: 4,
        updatedAt: '2026-07-18T00:00:00.000Z',
    });
    await expect(client.getManagerLifecycleSnapshot('workspace-1', 'TARGET@example.com', [
        'target@example.com',
        'replacement@example.com',
    ])).resolves.toEqual({
        authorizationRevision: 4,
        blockingDocumentId: 'target-only',
    });
});
test('conflicts a private ACL write with a concurrent Workspace member eligibility change', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Private lifecycle race',
        permission: {
            mode: 'private',
            memberGrants: [{
                    memberKey: 'target@example.com',
                    role: 'manager',
                }],
        },
        blocks: [],
        expectedAuthorizationRevision: 0,
    });
    expect(await client.getAuthorizationRevision('workspace-1')).toBe(1);
    memory.beforeTransaction(() => {
        memory.put({
            workspaceId: 'workspace-1',
            recordKey: 'DOCUMENT_AUTHORIZATION_REVISION',
            entryType: 'document-authorization-revision',
            revision: 2,
            updatedAt: '2026-07-18T00:01:00.000Z',
        });
    });
    await expect(client.update({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        expectedRevision: document.revision,
        expectedAuthorizationRevision: 1,
        permission: {
            mode: 'private',
            memberGrants: [{
                    memberKey: 'target@example.com',
                    role: 'manager',
                }, {
                    memberKey: 'viewer@example.com',
                    role: 'viewer',
                }],
        },
    })).rejects.toMatchObject({
        code: 'DocumentAuthorizationConflict',
        status: 409,
    });
    await expect(client.get({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
    })).resolves.toMatchObject({
        revision: 1,
        permission: {
            memberGrants: expect.not.arrayContaining([
                expect.objectContaining({
                    memberKey: 'viewer@example.com',
                }),
            ]),
        },
    });
});
test('binds private ACL mutations to the active principal generation', async () => {
    const memory = createMemoryDocumentClient();
    const memberKey = {
        workspaceId: 'workspace-1',
        recordKey: 'MEMBER#owner',
    };
    memory.put({
        ...memberKey,
        entryType: 'workspace-member',
        status: 'active',
        version: 1,
    });
    const guardedAccess = {
        ...ownerAccess,
        authorizationSnapshots: [{
                workspaceId: 'workspace-1',
                workspaceMemberKey: 'owner',
                workspaceMemberVersion: 1,
            }],
    };
    const client = createClient(memory);
    memory.beforeTransaction(() => {
        memory.put({
            ...memberKey,
            entryType: 'workspace-member',
            status: 'deactivated',
            version: 2,
        });
    });
    await expect(client.create({
        workspaceId: 'workspace-1',
        access: guardedAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Stale principal create',
        permission: {
            mode: 'private',
            memberGrants: [],
        },
        blocks: [],
        expectedAuthorizationRevision: 0,
    })).rejects.toMatchObject({
        code: 'DocumentAuthorizationChanged',
        status: 409,
    });
    expect(memory.items().filter(({ entryType }) => entryType === 'document')).toHaveLength(0);
});
test('rejects an authorization snapshot from another Workspace before writing', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    await expect(client.create({
        workspaceId: 'workspace-1',
        access: {
            ...ownerAccess,
            authorizationSnapshots: [{
                    workspaceId: 'workspace-2',
                    planningRevision: 1,
                }],
        },
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Cross-Workspace authorization',
        blocks: [],
    })).rejects.toMatchObject({
        status: 500,
        code: 'InvalidDocumentAuthorizationSnapshot',
    });
    expect(memory.items().filter(({ entryType }) => entryType === 'document')).toHaveLength(0);
});
test('allows in-memory enterprise authorization snapshots without a physical control table', async () => {
    const configuredTableName = Bun.env.ENTERPRISE_IDENTITY_TABLE_NAME;
    delete Bun.env.ENTERPRISE_IDENTITY_TABLE_NAME;
    try {
        const memory = createMemoryDocumentClient();
        const client = createClient(memory);
        await expect(client.create({
            workspaceId: 'workspace-1',
            access: {
                ...ownerAccess,
                authorizationSnapshots: [{
                        workspaceId: 'workspace-1',
                        enterpriseControlRevision: 1,
                    }],
            },
            kind: 'page',
            scope: { type: 'workspace' },
            title: 'In-memory enterprise authorization',
            blocks: [],
        })).resolves.toMatchObject({
            title: 'In-memory enterprise authorization',
            revision: 1,
        });
    }
    finally {
        if (configuredTableName === undefined) {
            delete Bun.env.ENTERPRISE_IDENTITY_TABLE_NAME;
        }
        else {
            Bun.env.ENTERPRISE_IDENTITY_TABLE_NAME =
                configuredTableName;
        }
    }
});
test('fences an OrgUnit-authorized create on the directory module OrgUnit structure row', async () => {
    const memory = createMemoryDocumentClient();
    let transaction;
    const proxyClient = {
        async send(command) {
            const actions = command.input.TransactItems;
            if (actions !== undefined) {
                transaction = structuredClone(actions);
            }
            return memory.client.send(command);
        },
    };
    const client = createClient({
        ...memory,
        client: proxyClient,
    });
    await client.create({
        workspaceId: 'workspace-1',
        access: {
            ...ownerAccess,
            authorizationSnapshots: [{
                    workspaceId: 'workspace-1',
                    orgStructureRevision: 0,
                }],
        },
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'OrgUnit authorization',
        blocks: [],
    });
    const structureCheck = (transaction ?? [])
        .flatMap(({ ConditionCheck }) => ConditionCheck === undefined ? [] : [ConditionCheck])
        .find(({ TableName }) => TableName === 'mukuroji-project-directory-local');
    // The guard inlines the key, so it must stay the row the directory module writes (ADR 0097).
    expect(structureCheck?.Key).toEqual(createOrgStructureKey('workspace-1'));
});
test('deduplicates principal and relation authorization guards in inherited create transactions', async () => {
    const memory = createMemoryDocumentClient();
    seedOwnerAuthorization(memory);
    seedPlanningAuthorization(memory, 1);
    let transaction;
    const proxyClient = {
        async send(command) {
            const actions = command.input.TransactItems;
            if (actions !== undefined) {
                transaction = structuredClone(actions);
            }
            return memory.client.send(command);
        },
    };
    const client = createClient({
        ...memory,
        client: proxyClient,
    });
    const planningSnapshot = planningAuthorizationSnapshot(1);
    await client.create({
        workspaceId: 'workspace-1',
        access: {
            ...ownerAccess,
            authorizationSnapshots: [
                ...ownerShareAccess.authorizationSnapshots,
                planningSnapshot,
            ],
        },
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Merged authorization guards',
        blocks: [],
        relations: [
            createGoalRelation('deduplicated-guard'),
        ],
        relationTargetAuthorizationSnapshots: [
            planningSnapshot,
        ],
    });
    const conditionChecks = (transaction ?? [])
        .flatMap(({ ConditionCheck }) => ConditionCheck === undefined
        ? []
        : [ConditionCheck]);
    expect(conditionChecks).toHaveLength(2);
    expect(conditionChecks.map(({ TableName }) => TableName)).toEqual([
        'mukuroji-workspace-access-local',
        'mukuroji-planning-local',
    ]);
});
test('rejects inherited create and content or lifecycle mutations when principal authorization expires', async () => {
    const expectAuthorizationRevocation = async (prepare) => {
        const memory = createMemoryDocumentClient();
        seedOwnerAuthorization(memory);
        const client = createClient(memory);
        const mutate = await prepare(client);
        memory.beforeTransaction(() => {
            seedOwnerAuthorization(memory, 2);
        });
        await expect(mutate()).rejects.toMatchObject({
            code: 'DocumentAuthorizationChanged',
            status: 409,
        });
    };
    await expectAuthorizationRevocation(async (client) => async () => client.create({
        workspaceId: 'workspace-1',
        access: ownerShareAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Inherited guarded create',
        blocks: [],
    }));
    await expectAuthorizationRevocation(async (client) => {
        const document = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            title: 'Guarded edit',
            blocks: [],
        });
        return async () => client.update({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerShareAccess,
            expectedRevision: document.revision,
            title: 'Revoked edit',
        });
    });
    await expectAuthorizationRevocation(async (client) => {
        const document = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            title: 'Guarded operations',
            blocks: [{
                    id: 'block-1',
                    type: 'paragraph',
                    text: 'Before',
                }],
        });
        return async () => client.applyOperations({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerShareAccess,
            input: {
                baseRevision: document.revision,
                clientId: 'editor-1',
                operations: [{
                        operationId: 'revoked-edit',
                        type: 'update-block',
                        blockId: 'block-1',
                        block: {
                            id: 'block-1',
                            type: 'paragraph',
                            text: 'After',
                        },
                    }],
            },
        });
    });
    await expectAuthorizationRevocation(async (client) => {
        const document = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            title: 'Guarded version restore',
            blocks: [],
        });
        const updated = await client.update({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerAccess,
            expectedRevision: document.revision,
            title: 'Updated title',
        });
        return async () => client.restoreVersion({
            workspaceId: 'workspace-1',
            documentId: document.id,
            versionId: `${document.id}:1`,
            expectedRevision: updated.revision,
            access: ownerShareAccess,
            validateRelationTargets: async () => [],
        });
    });
    await expectAuthorizationRevocation(async (client) => {
        const document = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            title: 'Guarded archive',
            blocks: [],
        });
        return async () => client.archive({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerShareAccess,
            expectedRevision: document.revision,
        });
    });
    await expectAuthorizationRevocation(async (client) => {
        const document = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            title: 'Guarded archive restore',
            blocks: [],
        });
        const archived = await client.archive({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerAccess,
            expectedRevision: document.revision,
        });
        return async () => client.restoreArchived({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerShareAccess,
            expectedRevision: archived.revision,
        });
    });
    await expectAuthorizationRevocation(async (client) => {
        const template = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'template',
            scope: { type: 'workspace' },
            title: 'Guarded template',
            blocks: [],
        });
        return async () => client.instantiateTemplate({
            workspaceId: 'workspace-1',
            templateId: template.id,
            access: ownerShareAccess,
            scope: { type: 'workspace' },
        });
    });
});
test('rejects comment mutations when principal authorization expires', async () => {
    const memory = createMemoryDocumentClient();
    seedOwnerAuthorization(memory);
    const client = createClient(memory);
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Guarded comments',
        blocks: [],
    });
    memory.beforeTransaction(() => {
        seedOwnerAuthorization(memory, 2);
    });
    await expect(client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerShareAccess,
        body: 'Revoked comment',
    })).rejects.toMatchObject({
        code: 'DocumentAuthorizationChanged',
        status: 409,
    });
    seedOwnerAuthorization(memory);
    const comment = await client.createComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        body: 'Existing comment',
    });
    memory.beforeTransaction(() => {
        seedOwnerAuthorization(memory, 2);
    });
    await expect(client.resolveComment({
        workspaceId: 'workspace-1',
        documentId: document.id,
        commentId: comment.id,
        access: ownerShareAccess,
        resolved: true,
    })).rejects.toMatchObject({
        code: 'DocumentAuthorizationChanged',
        status: 409,
    });
});
test('rejects preference and presence mutations when principal authorization expires', async () => {
    const expectAuthorizationRevocation = async (prepare) => {
        const memory = createMemoryDocumentClient();
        seedOwnerAuthorization(memory);
        const client = createClient(memory);
        const mutate = await prepare(client);
        memory.beforeTransaction(() => {
            seedOwnerAuthorization(memory, 2);
        });
        await expect(mutate()).rejects.toMatchObject({
            code: 'DocumentAuthorizationChanged',
            status: 409,
        });
    };
    await expectAuthorizationRevocation(async (client) => {
        const document = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            title: 'Guarded preference',
            blocks: [],
        });
        return async () => client.updatePreference({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerShareAccess,
            favorite: true,
        });
    });
    await expectAuthorizationRevocation(async (client) => {
        const document = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            title: 'Guarded presence',
            blocks: [],
        });
        return async () => client.heartbeatPresence({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerShareAccess,
            clientId: 'client-1',
        });
    });
    await expectAuthorizationRevocation(async (client) => {
        const document = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            title: 'Guarded presence leave',
            blocks: [],
        });
        await client.heartbeatPresence({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerAccess,
            clientId: 'client-1',
        });
        return async () => client.leavePresence({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerShareAccess,
            clientId: 'client-1',
        });
    });
});
test('binds ancestor ACL snapshots to document and related-item mutations', async () => {
    const expectAncestorAuthorizationRevocation = async (prepare) => {
        const memory = createMemoryDocumentClient();
        const client = createClient(memory);
        const parent = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'folder',
            scope: { type: 'workspace' },
            title: 'Authorization parent',
        });
        const mutate = await prepare(client, parent);
        memory.beforeTransaction(() => {
            mutateStoredDocument(memory, parent.id, (document) => {
                document.permission = {
                    mode: 'private',
                    memberGrants: [{
                            memberKey: 'replacement@example.com',
                            role: 'manager',
                        }],
                };
            });
        });
        await expect(mutate()).rejects.toMatchObject({
            code: 'DocumentAuthorizationChanged',
            status: 409,
        });
    };
    await expectAncestorAuthorizationRevocation(async (client, parent) => async () => client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        parentId: parent.id,
        title: 'Revoked child create',
        blocks: [],
    }));
    await expectAncestorAuthorizationRevocation(async (client, parent) => {
        const document = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            parentId: parent.id,
            title: 'Revoked child edit',
            blocks: [],
        });
        return async () => client.update({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerAccess,
            expectedRevision: document.revision,
            title: 'Must not commit',
        });
    });
    await expectAncestorAuthorizationRevocation(async (client, parent) => {
        const document = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            parentId: parent.id,
            title: 'Revoked child comment',
            blocks: [],
        });
        return async () => client.createComment({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerAccess,
            body: 'Must not commit',
        });
    });
    await expectAncestorAuthorizationRevocation(async (client, parent) => {
        const document = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            parentId: parent.id,
            title: 'Revoked child preference',
            blocks: [],
        });
        return async () => client.updatePreference({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerAccess,
            favorite: true,
        });
    });
    await expectAncestorAuthorizationRevocation(async (client, parent) => {
        const document = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            parentId: parent.id,
            title: 'Revoked child presence',
            blocks: [],
        });
        return async () => client.heartbeatPresence({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerAccess,
            clientId: 'revoked-client',
        });
    });
    await expectAncestorAuthorizationRevocation(async (client, parent) => {
        const document = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            parentId: parent.id,
            title: 'Revoked presence leave',
            blocks: [],
        });
        await client.heartbeatPresence({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerAccess,
            clientId: 'revoked-client',
        });
        return async () => client.leavePresence({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerAccess,
            clientId: 'revoked-client',
        });
    });
});
test('binds ancestor archive and topology snapshots to operation commits', async () => {
    const expectAncestorMutationConflict = async (mutateAncestor) => {
        const memory = createMemoryDocumentClient();
        const client = createClient(memory);
        const destination = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'folder',
            scope: { type: 'workspace' },
            title: 'Destination',
        });
        const parent = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'folder',
            scope: { type: 'workspace' },
            title: 'Mutable ancestor',
        });
        const document = await client.create({
            workspaceId: 'workspace-1',
            access: ownerAccess,
            kind: 'page',
            scope: { type: 'workspace' },
            parentId: parent.id,
            title: 'Guarded operations',
            blocks: [{
                    id: 'block-1',
                    type: 'paragraph',
                    text: 'Before',
                }],
        });
        memory.beforeTransaction(() => {
            mutateStoredDocument(memory, parent.id, (ancestor) => {
                mutateAncestor(ancestor);
                if (ancestor.parentId ===
                    '__destination__') {
                    ancestor.parentId =
                        destination.id;
                }
            });
        });
        await expect(client.applyOperations({
            workspaceId: 'workspace-1',
            documentId: document.id,
            access: ownerAccess,
            input: {
                baseRevision: document.revision,
                clientId: 'editor-1',
                operations: [{
                        operationId: 'ancestor-race-edit',
                        type: 'update-block',
                        blockId: 'block-1',
                        block: {
                            id: 'block-1',
                            type: 'paragraph',
                            text: 'After',
                        },
                    }],
            },
        })).rejects.toMatchObject({
            code: 'DocumentAuthorizationChanged',
            status: 409,
        });
    };
    await expectAncestorMutationConflict((ancestor) => {
        ancestor.archivedAt =
            '2026-07-18T00:01:00.000Z';
    });
    await expectAncestorMutationConflict((ancestor) => {
        ancestor.parentId = '__destination__';
    });
});
test('returns a concurrent-update conflict when operation retries are exhausted', async () => {
    const memory = createMemoryDocumentClient();
    const client = createClient(memory);
    const document = await client.create({
        workspaceId: 'workspace-1',
        access: ownerAccess,
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Retry exhaustion',
        blocks: [{
                id: 'block-1',
                type: 'paragraph',
                text: 'Before',
            }],
    });
    let attempts = 0;
    const rejectTransaction = () => {
        attempts += 1;
        memory.beforeTransaction(rejectTransaction);
        throw conditionalError();
    };
    memory.beforeTransaction(rejectTransaction);
    await expect(client.applyOperations({
        workspaceId: 'workspace-1',
        documentId: document.id,
        access: ownerAccess,
        input: {
            baseRevision: document.revision,
            clientId: 'editor-1',
            operations: [{
                    operationId: 'retry-exhaustion',
                    type: 'update-block',
                    blockId: 'block-1',
                    block: {
                        id: 'block-1',
                        type: 'paragraph',
                        text: 'After',
                    },
                }],
        },
    })).rejects.toMatchObject({
        code: 'DocumentConcurrentUpdate',
        status: 409,
    });
    expect(attempts).toBe(6);
});
function createPage(overrides = {}) {
    return {
        schemaVersion: 1,
        id: 'document-1',
        kind: 'page',
        scope: { type: 'workspace' },
        title: 'Document',
        position: 'a',
        revision: 1,
        permission: { mode: 'inherit', memberGrants: [] },
        relations: [],
        favorite: false,
        capabilities: {
            canView: false,
            canEdit: false,
            canComment: false,
            canShare: false,
            canManagePermissions: false,
            canArchive: false,
            canRestore: false,
            canExport: false,
        },
        createdByUserId: 'owner@example.com',
        updatedByUserId: 'owner@example.com',
        createdAt: '2026-07-18T00:00:00.000Z',
        updatedAt: '2026-07-18T00:00:00.000Z',
        blocks: [
            { id: 'block-a', type: 'paragraph', text: 'A1' },
            { id: 'block-b', type: 'paragraph', text: 'B1' },
        ],
        ...structuredClone(overrides),
    };
}
function createWhiteboard() {
    return {
        schemaVersion: 1,
        id: 'whiteboard-1',
        kind: 'whiteboard',
        scope: { type: 'workspace' },
        title: 'Whiteboard',
        position: 'a',
        revision: 1,
        permission: { mode: 'inherit', memberGrants: [] },
        relations: [],
        favorite: false,
        capabilities: {
            canView: false,
            canEdit: false,
            canComment: false,
            canShare: false,
            canManagePermissions: false,
            canArchive: false,
            canRestore: false,
            canExport: false,
        },
        createdByUserId: 'owner@example.com',
        updatedByUserId: 'owner@example.com',
        createdAt: '2026-07-18T00:00:00.000Z',
        updatedAt: '2026-07-18T00:00:00.000Z',
        whiteboard: {
            objects: [{
                    id: 'object-1',
                    type: 'note',
                    text: '<unsafe>',
                    bounds: { x: 10, y: 20, width: 100, height: 80 },
                    zIndex: 1,
                }],
            connectors: [],
            frames: [],
        },
    };
}
function createClient(memory, now = () => new Date('2026-07-18T00:00:00.000Z'), auditTableName) {
    let id = 0;
    return new DynamoDbDocumentsClient({
        tableName: 'documents-table',
        documentClient: memory.client,
        autoCreateLocal: false,
        now,
        generateId: () => `generated-${++id}`,
        publicShareTokenSecret: 'test-public-share-token-secret-with-at-least-32-bytes',
        auditTableName,
    });
}
function mutateStoredDocument(memory, documentId, mutate) {
    const stored = memory.items().find((item) => item.entryType === 'document' &&
        item.documentId === documentId);
    if (stored === undefined) {
        throw new Error(`Stored Document ${documentId} was not found.`);
    }
    const document = structuredClone(stored.document);
    mutate(document);
    document.revision += 1;
    document.updatedAt =
        '2026-07-18T00:01:00.000Z';
    memory.put({
        ...stored,
        revision: Number(stored.revision) + 1,
        document,
    });
}
function seedOwnerAuthorization(memory, version = 1) {
    memory.put({
        workspaceId: 'workspace-1',
        recordKey: 'MEMBER#owner@example.com',
        entryType: 'workspace-member',
        status: 'active',
        version,
    });
}
function planningAuthorizationSnapshot(revision) {
    return {
        workspaceId: 'workspace-1',
        planningRevision: revision,
    };
}
function seedPlanningAuthorization(memory, revision) {
    memory.put({
        workspaceId: 'FENCE#workspace-1',
        recordKey: 'META',
        entryType: 'planning-meta',
        schemaVersion: 1,
        revision,
    });
}
function createGoalRelation(goalId) {
    return {
        id: `relation-${goalId}`,
        source: { kind: 'document' },
        target: { kind: 'goal', goalId },
        createdByUserId: 'owner@example.com',
        createdAt: '2026-07-18T00:00:00.000Z',
    };
}
function createWorkItemRelation(relationId, workItemId) {
    return {
        id: relationId,
        source: { kind: 'document' },
        target: {
            kind: 'work-item',
            workItemId,
        },
        createdByUserId: 'owner@example.com',
        createdAt: '2026-07-18T00:00:00.000Z',
    };
}
function findWorkItemBacklinkTargetFence(memory, workItemId) {
    return memory.items().find((item) => item.entryType ===
        'document-backlink-target-fence' &&
        item.targetKind === 'work-item' &&
        item.targetId === workItemId);
}
function getPreparedFencePutItem(prepared) {
    const item = prepared.transactWriteItem.Put?.Item;
    if (item === undefined) {
        throw new Error('Expected a prepared fence Put.');
    }
    return item;
}
function createMemoryDocumentClient() {
    const stored = new Map();
    const transactionActionCounts = [];
    const readKeys = [];
    let queryPageSize = Number.POSITIVE_INFINITY;
    let beforeNextTransaction;
    const client = {
        async send(command) {
            const input = command.input;
            const transaction = input.TransactItems;
            if (transaction !== undefined) {
                transactionActionCounts.push(transaction.length);
                const beforeTransaction = beforeNextTransaction;
                beforeNextTransaction = undefined;
                beforeTransaction?.();
                const pending = new Map([...stored].map(([key, item]) => [key, structuredClone(item)]));
                // As in DynamoDB, a cancelled transaction names the action whose condition failed.
                transaction.forEach((action, index) => {
                    try {
                        applyTransactionAction(pending, action);
                    }
                    catch (error) {
                        if (!(error instanceof Error) || error.name !== 'TransactionCanceledException')
                            throw error;
                        throw transactionCancellationError(transaction.map((_, position) => position === index ? 'ConditionalCheckFailed' : 'None'));
                    }
                });
                stored.clear();
                for (const [key, item] of pending)
                    stored.set(key, item);
                return {};
            }
            const key = input.Key;
            if (key !== undefined) {
                const mapKey = memoryKey(key.workspaceId, key.recordKey);
                if (command.constructor.name === 'DeleteCommand') {
                    if (!matchesCondition(stored.get(mapKey), input))
                        throw conditionalError();
                    stored.delete(mapKey);
                    return {};
                }
                readKeys.push(structuredClone(key));
                return { Item: structuredClone(stored.get(mapKey)) };
            }
            const item = input.Item;
            if (item !== undefined) {
                const mapKey = memoryKey(item.workspaceId ?? item.directoryId, item.recordKey ?? item.eventId);
                if (!matchesCondition(stored.get(mapKey), input))
                    throw conditionalError();
                stored.set(mapKey, structuredClone(item));
                return {};
            }
            if (typeof input.KeyConditionExpression === 'string') {
                const values = input.ExpressionAttributeValues;
                const workspaceId = values[':workspaceId'];
                const start = input.ExclusiveStartKey?.recordKey;
                let matches = [...stored.values()]
                    .filter((candidate) => candidate.workspaceId ===
                    workspaceId);
                if (input.KeyConditionExpression.includes('BETWEEN')) {
                    const startKey = String(values[':startKey']);
                    const endKey = String(values[':endKey']);
                    matches = matches.filter(({ recordKey }) => String(recordKey) >= startKey &&
                        String(recordKey) <= endKey);
                }
                else {
                    const prefix = String(values[':prefix'] ?? '');
                    matches = matches.filter(({ recordKey }) => String(recordKey).startsWith(prefix));
                }
                matches = matches
                    .sort((left, right) => String(left.recordKey).localeCompare(String(right.recordKey)));
                if (input.ScanIndexForward === false)
                    matches.reverse();
                if (start !== undefined) {
                    const startIndex = matches.findIndex(({ recordKey }) => recordKey === start);
                    matches = startIndex < 0 ? matches : matches.slice(startIndex + 1);
                }
                const limit = Math.min(typeof input.Limit === 'number'
                    ? input.Limit
                    : matches.length, queryPageSize);
                const page = matches.slice(0, limit);
                const hasNext = matches.length > page.length;
                // As in DynamoDB, the filter applies to the page read, so a page of unrelated rows comes
                // back with no items and a key to read on from.
                const items = input.FilterExpression === 'parentCommentId = :rootCommentId AND entryType = :entryType'
                    ? page.filter((candidate) => candidate.parentCommentId === values[':rootCommentId'] &&
                        candidate.entryType === values[':entryType'])
                    : page;
                return {
                    Items: structuredClone(items),
                    ...(hasNext && page.at(-1) !== undefined
                        ? {
                            LastEvaluatedKey: {
                                workspaceId: page.at(-1)?.workspaceId,
                                recordKey: page.at(-1)?.recordKey,
                            },
                        }
                        : {}),
                };
            }
            throw new Error(`Unsupported command: ${command.constructor.name}`);
        },
    };
    return {
        client,
        items: () => [...stored.values()].map((item) => structuredClone(item)),
        transactionActionCounts: () => [...transactionActionCounts],
        readKeys: () => structuredClone(readKeys),
        clearReadKeys: () => {
            readKeys.length = 0;
        },
        put: (item) => {
            stored.set(memoryKey(item.workspaceId, item.recordKey), structuredClone(item));
        },
        remove: (workspaceId, recordKey) => {
            stored.delete(memoryKey(workspaceId, recordKey));
        },
        setQueryPageSize: (pageSize) => {
            queryPageSize = pageSize;
        },
        beforeTransaction: (callback) => {
            beforeNextTransaction = callback;
        },
    };
}
function applyTransactionAction(items, action) {
    const operation = action.Put ?? action.Delete ?? action.ConditionCheck;
    if (operation === undefined)
        throw new Error('Unsupported transaction action.');
    const item = operation.Item;
    const key = (operation.Key ?? item);
    const mapKey = memoryKey(key.workspaceId ?? key.directoryId, key.recordKey ?? key.eventId);
    const current = items.get(mapKey);
    if (!matchesCondition(current, operation))
        throw conditionalError();
    if (action.Put !== undefined && item !== undefined)
        items.set(mapKey, structuredClone(item));
    else if (action.Delete !== undefined)
        items.delete(mapKey);
}
function matchesCondition(current, operation) {
    const condition = operation.ConditionExpression;
    if (typeof condition !== 'string')
        return true;
    if (condition === 'attribute_not_exists(workspaceId)')
        return current === undefined;
    if (condition ===
        'attribute_not_exists(workspaceId) OR (entryType = :commentWindowEntryType AND documentId = :commentWindowDocumentId AND revision = :commentWindowRevision)') {
        const values = operation.ExpressionAttributeValues;
        return (current === undefined ||
            (current.entryType === values[':commentWindowEntryType'] &&
                current.documentId === values[':commentWindowDocumentId'] &&
                current.revision === values[':commentWindowRevision']));
    }
    if (condition ===
        'attribute_not_exists(workspaceId) OR expiresAtEpoch <= :operationReceiptNowEpoch') {
        const values = operation.ExpressionAttributeValues;
        return (current === undefined ||
            Number(current.expiresAtEpoch) <=
                Number(values[':operationReceiptNowEpoch']));
    }
    if (condition ===
        'attribute_exists(workspaceId) AND (attribute_not_exists(expiresAtEpoch) OR expiresAtEpoch > :nowEpoch)') {
        const values = operation.ExpressionAttributeValues;
        return current !== undefined && (current.expiresAtEpoch === undefined ||
            Number(current.expiresAtEpoch) > Number(values[':nowEpoch']));
    }
    if (condition === 'attribute_not_exists(preferenceRevision)') {
        return current?.preferenceRevision === undefined;
    }
    if (condition ===
        'attribute_not_exists(#directoryId) AND attribute_not_exists(#eventId)') {
        return current === undefined;
    }
    if (condition === 'attribute_not_exists(revokedAt)')
        return current?.revokedAt === undefined;
    if (condition === 'attribute_not_exists(userId) OR userId = :userId') {
        const values = operation.ExpressionAttributeValues;
        return current?.userId === undefined || current.userId === values[':userId'];
    }
    const values = operation.ExpressionAttributeValues;
    if (condition === 'revision = :expectedRevision') {
        return current?.revision === values[':expectedRevision'];
    }
    if (condition ===
        'revision = :expectedDocumentAuthorizationRevision') {
        return current?.revision ===
            values[':expectedDocumentAuthorizationRevision'];
    }
    const commentRevision = /^(attribute_not_exists\(revision\)|revision = :expectedRevision) AND updatedAt = :updatedAt( AND attribute_not_exists\(deletedAt\))?$/u.exec(condition);
    if (commentRevision) {
        const revisionMatches = commentRevision[1] === 'attribute_not_exists(revision)'
            ? current?.revision === undefined
            : current?.revision === values[':expectedRevision'];
        return revisionMatches &&
            current?.updatedAt === values[':updatedAt'] &&
            (commentRevision[2] === undefined || current?.deletedAt === undefined);
    }
    if (condition === 'preferenceRevision = :expectedPreferenceRevision') {
        return (current?.preferenceRevision ===
            values[':expectedPreferenceRevision']);
    }
    if (condition ===
        'resolved = :unresolved AND updatedAt = :parentUpdatedAt') {
        return (current?.resolved === values[':unresolved'] &&
            current?.updatedAt === values[':parentUpdatedAt']);
    }
    if (condition === 'clientId = :clientId') {
        return current?.clientId === values[':clientId'];
    }
    if (condition.includes('#entryType = :entryType') &&
        condition.includes('targetKind = :targetKind') &&
        condition.includes('targetId = :targetId') &&
        condition.includes('#version = :expectedVersion')) {
        const expectedCount = values[':expectedCount'] ??
            values[':zero'];
        return (current?.entryType ===
            values[':entryType'] &&
            current?.schemaVersion ===
                values[':schemaVersion'] &&
            current?.targetKind ===
                values[':targetKind'] &&
            current?.targetId ===
                values[':targetId'] &&
            current?.activeBacklinkCount ===
                expectedCount &&
            current?.version ===
                values[':expectedVersion'] &&
            (!condition.includes('attribute_not_exists(deletedAt)') ||
                current?.deletedAt === undefined));
    }
    if (condition.includes('#authorization')) {
        const names = operation.ExpressionAttributeNames;
        const valueEntries = operation.ExpressionAttributeValues;
        if (names === undefined || valueEntries === undefined) {
            return false;
        }
        if (condition.includes('attribute_not_exists(#authorizationKey)') &&
            current === undefined) {
            return true;
        }
        return [
            ...condition.matchAll(/(#authorization\d+) = (:authorization\d+)/gu),
        ].every(([, name, value]) => current?.[names[name]] ===
            valueEntries[value]);
    }
    throw new Error(`Unsupported condition: ${condition}`);
}
function memoryKey(workspaceId, recordKey) {
    return `${String(workspaceId)}\0${String(recordKey)}`;
}
function conditionalError() {
    return transactionCancellationError([
        'ConditionalCheckFailed',
    ]);
}
function transactionCancellationError(cancellationReasonCodes) {
    const error = new Error('transaction canceled');
    error.name = 'TransactionCanceledException';
    Object.assign(error, {
        CancellationReasons: cancellationReasonCodes.map((Code) => ({ Code })),
    });
    return error;
}
