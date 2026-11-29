import { expect, test } from 'bun:test';
import { DocumentError } from '../errors';
import { collectDocumentRelationTargets, reduceDocumentOperations, renderDocumentExport, validateDocumentPayload, } from './document-content';
/**
 * Stands in for the Markdown parser in pages without raw HTML, open blocks, or references; the
 * export escaping itself is tested with the real parser next to the DynamoDB client.
 */
const plainMarkdownInspector = {
    findHtml: () => [],
    findOpenBlock: () => undefined,
    localizeReferences: (text) => text,
    keepsBlocksApart: () => true,
};
test('reduces independent stale-base operations without mutating the input snapshot', () => {
    const original = createPage({ revision: 2 });
    const reduced = reduceDocumentOperations({
        document: original,
        elementRevisions: {
            'block:block-a': 1,
            'block:block-b': 1,
        },
        baseRevision: 1,
        nextRevision: 3,
        operations: [
            {
                type: 'update-block',
                operationId: 'operation-a',
                blockId: 'block-a',
                block: {
                    id: 'block-a',
                    type: 'paragraph',
                    text: 'A2',
                },
            },
            {
                type: 'update-block',
                operationId: 'operation-b',
                blockId: 'block-b',
                block: {
                    id: 'block-b',
                    type: 'paragraph',
                    text: 'B2',
                },
            },
        ],
    });
    expect(original.blocks[0]).toMatchObject({
        id: 'block-a',
        type: 'paragraph',
        text: 'A1',
    });
    expect(original.blocks[1]).toMatchObject({
        id: 'block-b',
        type: 'paragraph',
        text: 'B1',
    });
    expect(reduced.document.revision).toBe(3);
    expect(reduced.document.kind).toBe('page');
    if (reduced.document.kind !== 'page') {
        throw new Error('Expected the reduced document to remain a page.');
    }
    expect(reduced.document.blocks[0]).toMatchObject({
        id: 'block-a',
        text: 'A2',
    });
    expect(reduced.document.blocks[1]).toMatchObject({
        id: 'block-b',
        text: 'B2',
    });
});
test('validates, renders, and collects relations without AWS or Hono dependencies', () => {
    const page = createPage({
        relations: [{
                id: 'relation-1',
                source: { kind: 'document' },
                target: {
                    kind: 'work-item',
                    workItemId: 'team/team-1/issue/issue-1',
                },
                createdByUserId: 'owner@example.com',
                createdAt: '2026-07-18T00:00:00.000Z',
            }],
    });
    expect(() => validateDocumentPayload(page)).not.toThrow();
    expect(renderDocumentExport(page, 'markdown', plainMarkdownInspector).content).toContain('# Document');
    expect(collectDocumentRelationTargets(page)).toEqual([{
            kind: 'work-item',
            workItemId: 'team/team-1/issue/issue-1',
        }]);
});
test('renders a table as one GitHub Flavored Markdown table without blank lines between rows', () => {
    const page = createPage({
        blocks: [{
                id: 'block-table',
                type: 'table',
                columns: ['Name', 'Note'],
                rows: [
                    { id: 'row-1', cells: [{ id: 'cell-1', text: 'A' }, { id: 'cell-2', text: 'x' }] },
                    { id: 'row-2', cells: [{ id: 'cell-3', text: 'B' }, { id: 'cell-4', text: 'y' }] },
                ],
            }],
    });
    expect(renderDocumentExport(page, 'markdown', plainMarkdownInspector).content).toBe('# Document\n\n| Name | Note |\n| --- | --- |\n| A | x |\n| B | y |\n');
});
test('parses only the parts that can join a neighbour, within a budget for the page', () => {
    /** Texts the export asked the parser to read. */
    const parsed = [];
    /**
     * Records a text and returns no finding.
     *
     * @param text - Markdown the export reads.
     * @returns `true`, so neighbours are kept apart.
     */
    const record = (text) => {
        parsed.push(text);
        return true;
    };
    const inspector = {
        findHtml: (text) => (record(text) ? [] : []),
        findOpenBlock: (text) => (record(text) ? undefined : undefined),
        localizeReferences: (text) => (record(text) ? text : text),
        keepsBlocksApart: (previous, next) => record(previous) && record(next),
    };
    const dense = '*a'.repeat(501);
    const deep = `${'- '.repeat(9)}deep`;
    const page = createPage({
        blocks: [
            { id: 'block-1', type: 'paragraph', text: 'kept *x*' },
            { id: 'block-2', type: 'paragraph', text: dense },
            { id: 'block-3', type: 'paragraph', text: deep },
            { id: 'block-4', type: 'table', columns: ['*a*'], rows: [] },
            { id: 'block-5', type: 'heading', level: 1, text: 'Heading' },
            { id: 'block-6', type: 'checklist', items: Array.from({ length: 1_001 }, (_, index) => ({
                    id: `item-${index}`,
                    text: 'x',
                    checked: false,
                })) },
            { id: 'block-7', type: 'paragraph', text: 'after' },
        ],
    });
    const content = renderDocumentExport(page, 'markdown', inspector).content;
    // A paragraph past the limits is written as literal text without being read: dense emphasis,
    // or a line nested deeper than the limit.
    expect(content).toContain(`\n\n${'\\*a'.repeat(501)}\n\n`);
    expect(content).toContain('\n\n\\- \\- \\- \\- \\- \\- \\- \\- \\- deep\n\n');
    // A list past the limits is not read either; boundaries keep it apart from its neighbours.
    expect(content).toContain('| \\*a\\* |\n| --- |\n\n## Heading\n\n[mukuroji-block-boundary]: #\n\n- [ ] x\n');
    expect(content).toEndWith('- [ ] x\n\n[mukuroji-block-boundary]: #\n\nafter\n');
    expect(parsed.some((text) => text.includes('*a*a') || text.includes('deep') || text.includes('Heading'))).toBe(false);
    expect(parsed.some((text) => text.includes('- [ ] x'))).toBe(false);
    expect(parsed).toContain('kept *x*');
    expect(parsed).toContain('after');
});
test('rejects malformed document payloads with domain errors', () => {
    const missingBlocks = createPage();
    Reflect.deleteProperty(missingBlocks, 'blocks');
    const duplicateRelations = createPage({
        relations: [
            createRelation('relation-1'),
            createRelation('relation-1'),
        ],
    });
    const invalidRevision = createPage({ revision: 0 });
    const oversizedPosition = createPage({
        position: 'a'.repeat(1_001),
    });
    for (const document of [
        missingBlocks,
        duplicateRelations,
        invalidRevision,
        oversizedPosition,
    ]) {
        expect(() => validateDocumentPayload(document)).toThrow(DocumentError);
    }
});
test('rejects slash and backslash protocol-relative embed URLs', () => {
    for (const url of [
        '//evil.example/path',
        '/\\evil.example/path',
    ]) {
        const page = createPage({
            blocks: [{
                    id: 'embed-1',
                    type: 'embed',
                    url,
                }],
        });
        expect(() => validateDocumentPayload(page)).toThrow(DocumentError);
    }
});
test('accepts checklist item due dates that are real calendar dates', () => {
    const page = createPage({
        blocks: [{
                id: 'checklist-1',
                type: 'checklist',
                items: [{
                        id: 'item-1',
                        text: 'Send the minutes',
                        checked: false,
                        assigneeMemberKey: 'owner@example.com',
                        dueDate: '2028-02-29',
                    }],
            }],
    });
    expect(() => validateDocumentPayload(page)).not.toThrow();
});
test('rejects checklist item due dates that are not YYYY-MM-DD calendar dates', () => {
    for (const dueDate of ['2027-02-29', '2027-1-05', '2027-01-05T00:00:00.000Z', '']) {
        const page = createPage({
            blocks: [{
                    id: 'checklist-1',
                    type: 'checklist',
                    items: [{ id: 'item-1', text: 'Send the minutes', checked: false, dueDate }],
                }],
        });
        expect(() => validateDocumentPayload(page)).toThrow(DocumentError);
    }
});
/**
 * Creates a valid relation for payload validation tests.
 *
 * @param id - Stable relation identifier.
 * @returns A valid document relation.
 */
function createRelation(id) {
    return {
        id,
        source: { kind: 'document' },
        target: {
            kind: 'work-item',
            workItemId: 'team/team-1/issue/issue-1',
        },
        createdByUserId: 'owner@example.com',
        createdAt: '2026-07-18T00:00:00.000Z',
    };
}
/**
 * Creates a valid page snapshot for pure domain tests.
 *
 * @param overrides - Fields to replace in the canonical fixture.
 * @returns A valid page document.
 */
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
