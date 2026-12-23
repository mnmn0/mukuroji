import { describe, expect, test } from 'bun:test'
import {
  createDefaultDueDateWorkItemSchedule,
  WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
  WORK_ITEM_SCHEMA_VERSION,
  type CanonicalWorkItem,
  type ScheduleDependencyConstraint,
  type TeamWorkItemHierarchyNode,
  type WorkItemScheduleDependency,
} from '@mukuroji/contracts'
import {
  measureWorkItemImportContentBytes,
  WORK_ITEM_IMPORT_MAPPING_FIELD_MAX_LENGTH,
  WORK_ITEM_IMPORT_MAPPING_MAX_ENTRIES,
  WORK_ITEM_IMPORT_MAX_BYTES,
} from '@mukuroji/contracts'
import { readDeveloperImportSource, suggestDeveloperImportMapping } from '../src/developer-platform/model/importSources'
import { createMsProjectXml, readMsProjectXml } from '../src/developer-platform/model/msProjectXml'
import { createSpreadsheetWorkbook, findSpreadsheetTable, readSpreadsheetWorkbook } from '../src/shared/lib/files/spreadsheet'
import { createDeveloperExportFile, createDeveloperExportRows, type DeveloperExportContext } from '../src/developer-platform/model/transfers'
import { parseXmlDocument } from '../src/shared/lib/files/xmlDocument'
import { createZipArchive, readZipArchive } from '../src/shared/lib/zipArchive'

/** Workbook saved by openpyxl: a title row above the header, shared strings, and date cells. */
const openpyxlWorkbook = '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'

const zipLimits = { maxEntries: 10, maxEntryBytes: 1_000, maxTotalBytes: 2_000 }

/**
 * Builds an exported Work Item.
 *
 * @param overrides - Fields to replace.
 * @returns The Work Item.
 */
function workItem(overrides: Partial<CanonicalWorkItem>): CanonicalWorkItem {
  return {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    id: 'item',
    teamId: 'team-a',
    title: 'Item',
    assigneeUserId: 'user-owner',
    creatorMemberKey: 'member-owner',
    customFieldValues: {},
    statusCategory: 'unstarted',
    workflowSchemaVersion: WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
    workflowStatusId: 'todo',
    dueDate: '2026-08-03',
    schedule: createDefaultDueDateWorkItemSchedule('2026-08-03'),
    priority: 'medium',
    relationIds: [],
    source: 'dynamodb',
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-02T00:00:00.000Z',
    ...overrides,
  }
}

/**
 * Builds a hierarchy node.
 *
 * @param workItemId - Work Item.
 * @param parentWorkItemId - Parent, or null at the top.
 * @param depth - Outline depth.
 * @param wbsNumber - WBS number.
 * @returns The node.
 */
function node(workItemId: string, parentWorkItemId: string | null, depth: number, wbsNumber: string): TeamWorkItemHierarchyNode {
  return { workItemId, parentWorkItemId, depth, wbsNumber, hierarchyRank: wbsNumber, childWorkItemIds: [] }
}

/**
 * Builds a schedule dependency.
 *
 * @param predecessor - Predecessor Work Item.
 * @param successor - Successor Work Item.
 * @param lagDays - Lag.
 * @returns The dependency.
 */
function dependency(predecessor: string, successor: string, lagDays: number): WorkItemScheduleDependency {
  return {
    id: `${predecessor}-${successor}`,
    predecessor: { teamId: 'team-a', workItemId: predecessor },
    successor: { teamId: 'team-a', workItemId: successor },
    type: 'finish-to-start',
    lagDays,
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
  }
}

const items = [
  workItem({
    id: 'design',
    title: 'Design',
    relationIds: ['blocks:build', 'related:outside'],
    contributorAssignments: [
      { assignmentId: 'a1', memberUserId: 'user-dev', plannedEffortMinutes: 120, status: 'planned' },
      { assignmentId: 'a2', jobRoleId: 'designer', status: 'in-progress' },
    ],
    acceptanceCriteria: [
      { id: '1'.repeat(32), text: 'Spec reviewed', satisfied: true },
      { id: '2'.repeat(32), text: 'Tests pass', satisfied: false },
    ],
  }),
  workItem({ id: 'build', title: '=Build', relationIds: ['parent:plan', 'blockedBy:design'], customFieldValues: { risk: 'high' } }),
  workItem({ id: 'plan', title: 'Plan', statusCategory: 'completed', description: 'Line 1\nLine 2' }),
]

const context: DeveloperExportContext = {
  hierarchies: new Map([['team-a', [node('plan', null, 0, '1'), node('design', 'plan', 1, '1.1'), node('build', 'plan', 1, '1.2')]]]),
  dependencies: [dependency('design', 'build', 2), dependency('outside', 'build', 0)],
}

const exportedAt = new Date('2026-07-10T00:00:00.000Z')

describe('Developer Platform ZIP and XML readers', () => {
  test('reads back stored entries and enforces the entry limits', async () => {
    const archive = createZipArchive([
      { name: 'a.txt', data: new TextEncoder().encode('alpha') },
      { name: 'dir/b.txt', data: new TextEncoder().encode('beta') },
    ])

    const files = await readZipArchive(archive, zipLimits)
    expect(new TextDecoder().decode(files.get('dir/b.txt'))).toBe('beta')
    expect([...(await readZipArchive(archive, zipLimits, (name) => name === 'a.txt')).keys()]).toEqual(['a.txt'])
    await expect(readZipArchive(archive, { ...zipLimits, maxEntryBytes: 4 })).rejects.toThrow('too large')
    await expect(readZipArchive(archive, { ...zipLimits, maxEntries: 1 })).rejects.toThrow('too many entries')
    await expect(readZipArchive(new Uint8Array(30), zipLimits)).rejects.toThrow('not a ZIP archive')
    // A stored entry's bytes follow its 30-byte local header and name; one flipped byte fails the CRC.
    const corrupted = archive.slice()
    corrupted[30 + 'a.txt'.length] ^= 0xff
    await expect(readZipArchive(corrupted, zipLimits)).rejects.toThrow('corrupted')
  })

  test('rejects document type declarations and unknown entities', () => {
    expect(() => parseXmlDocument('<!DOCTYPE x [<!ENTITY e "boom">]><x>&e;</x>')).toThrow('Document type')
    expect(() => parseXmlDocument('<x>&e;</x>')).toThrow('&e;')
    expect(parseXmlDocument('<a:x b:y="1 &amp; 2">&#x41;<![CDATA[<b>]]></a:x>')).toEqual({
      name: 'x',
      attributes: { y: '1 & 2' },
      children: ['A', '<b>'],
    })
  })
})

describe('Developer Platform workbook import', () => {
  test('rejects a sparse worksheet whose padded rows would exceed the cell limit', async () => {
    const encoder = new TextEncoder()
    // One far-right cell per row is few cells, but every row would be padded to 16,384 entries.
    const sheetRows = Array.from({ length: 200 }, (_, index) =>
      `<row r="${index + 1}"><c r="XFD${index + 1}" t="inlineStr"><is><t>x</t></is></c></row>`).join('')
    const workbook = createZipArchive([
      { name: 'xl/workbook.xml', data: encoder.encode('<workbook><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>') },
      { name: 'xl/_rels/workbook.xml.rels', data: encoder.encode('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>') },
      { name: 'xl/worksheets/sheet1.xml', data: encoder.encode(`<worksheet><sheetData>${sheetRows}</sheetData></worksheet>`) },
    ])

    await expect(readSpreadsheetWorkbook(workbook)).rejects.toThrow('too many cells')
  })

  test('decodes SpreadsheetML escapes once and writes literal escape text back unchanged', async () => {
    const encoder = new TextEncoder()
    const workbook = createZipArchive([
      { name: 'xl/workbook.xml', data: encoder.encode('<workbook><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>') },
      { name: 'xl/_rels/workbook.xml.rels', data: encoder.encode('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>') },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: encoder.encode('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Line_x000D_ end _x005F_x000D_</t></is></c></row></sheetData></worksheet>'),
      },
    ])
    expect((await readSpreadsheetWorkbook(workbook))[0]?.rows).toEqual([['Line\r end _x000D_']])

    const written = createSpreadsheetWorkbook([{ name: 'S', columns: ['text'], rows: [['keep _x000D_ as typed']] }])
    expect((await readSpreadsheetWorkbook(written))[0]?.rows).toEqual([['text'], ['keep _x000D_ as typed']])
  })

  test('finds the header row and reads shared strings, numbers, booleans, and dates of a saved workbook', async () => {
    const table = findSpreadsheetTable(await readSpreadsheetWorkbook(Uint8Array.from(atob(openpyxlWorkbook), (character) => character.charCodeAt(0))))

    expect(table.sheetName).toBe('Plan')
    expect(table.headerRow).toBe(2)
    expect(table.rows).toEqual([
      { Key: 'a', Title: 'Design', Due: '2026-08-03', Effort: 2.5, Done: true },
      { Key: 'b', Title: 'Build & test', Due: '2026-08-10', Effort: 4, Done: false },
    ])
  })
})

describe('Developer Platform Work Item export', () => {
  test('writes CSV rows in outline order with parents, dependencies, relations, contributors, and criteria', async () => {
    const file = createDeveloperExportFile('csv', items, context, exportedAt)
    const lines = (await file.blob.text()).replace(/^\ufeff/u, '').split('\r\n')

    expect(file.fileName).toBe('mukuroji-work-items-2026-07-10.csv')
    expect(lines[0]).toBe('key,id,teamId,wbsNumber,outlineLevel,parentId,title,description,assignedProjectId,assigneeUserId,workItemTypeId,workflowStatusId,statusCategory,dueDate,schedule,priority,dependencies,relations,contributors,acceptanceCriteria,origin.kind,origin.channel,revision,createdAt,updatedAt,customFieldValues.risk')
    expect(lines.slice(1).map((line) => line.split(',')[0])).toEqual(['plan', 'design', 'build', ''])
    expect(lines.join('\n')).toContain(',blocks:build,member:user-dev effort:120 status:planned; role:designer status:in-progress,"[x] Spec reviewed\n[ ] Tests pass",')
    expect(lines.join('\n')).toContain(',1.2,2,plan,\'=Build,')
    expect(lines.join('\n')).toContain(',design FS +2,blockedBy:design,,,')
  })

  test('writes the same structure to JSON in the shape import reads', async () => {
    const file = createDeveloperExportFile('json', items, context, exportedAt)
    const body: unknown = JSON.parse(await file.blob.text())

    expect(body).toMatchObject({
      workItems: [
        { id: 'plan', wbsNumber: '1', outlineLevel: 1 },
        {
          id: 'design',
          parentId: 'plan',
          relations: [{ type: 'blocks', key: 'build' }],
          contributors: [
            { memberUserId: 'user-dev', plannedEffortMinutes: 120, status: 'planned' },
            { jobRoleId: 'designer', status: 'in-progress' },
          ],
          acceptanceCriteria: [{ text: 'Spec reviewed', satisfied: true }, { text: 'Tests pass', satisfied: false }],
        },
        {
          id: 'build',
          parentId: 'plan',
          dependencies: [{ key: 'design', type: 'finish-to-start', lagDays: 2 }],
          relations: [{ type: 'blockedBy', key: 'design' }],
        },
      ],
    })
  })

  test('re-imports an exported workbook with the same rows and a mapping for every structure column', async () => {
    const csvFile = createDeveloperExportFile('csv', items, context, exportedAt)
    const workbookFile = createDeveloperExportFile('xlsx', items, context, exportedAt)
    const csvSource = await readDeveloperImportSource('csv', fileFrom('export.csv', new Uint8Array(await csvFile.blob.arrayBuffer())))
    const workbookSource = await readDeveloperImportSource('xlsx', fileFrom('export.xlsx', new Uint8Array(await workbookFile.blob.arrayBuffer())))

    expect(workbookFile.fileName).toBe('mukuroji-work-items-2026-07-10.xlsx')
    expect(workbookSource.format).toBe('json')
    expect(workbookSource.headers).toEqual(csvSource.headers)
    const rows: unknown = JSON.parse(workbookSource.content)
    expect(rows).toEqual([
      expect.objectContaining({ id: 'plan', wbsNumber: '1', outlineLevel: '1', title: 'Plan', description: 'Line 1\nLine 2', statusCategory: 'completed' }),
      expect.objectContaining({
        id: 'design',
        parentId: 'plan',
        relations: 'blocks:build',
        contributors: 'member:user-dev effort:120 status:planned; role:designer status:in-progress',
        acceptanceCriteria: '[x] Spec reviewed\n[ ] Tests pass',
        dueDate: '2026-08-03',
        schedule: JSON.stringify(createDefaultDueDateWorkItemSchedule('2026-08-03')),
      }),
      expect.objectContaining({ id: 'build', title: '=Build', dependencies: 'design FS +2', 'customFieldValues.risk': 'high' }),
    ])
    expect(suggestDeveloperImportMapping(workbookSource.headers)).toEqual([
      { sourceField: 'key', targetField: 'importKey' },
      { sourceField: 'parentId', targetField: 'parentKey' },
      { sourceField: 'title', targetField: 'title' },
      { sourceField: 'description', targetField: 'description' },
      { sourceField: 'assignedProjectId', targetField: 'assignedProjectId' },
      { sourceField: 'assigneeUserId', targetField: 'assigneeUserId' },
      { sourceField: 'workItemTypeId', targetField: 'workItemTypeId' },
      { sourceField: 'workflowStatusId', targetField: 'workflowStatusId' },
      { sourceField: 'schedule', targetField: 'schedule' },
      { sourceField: 'priority', targetField: 'priority' },
      { sourceField: 'dependencies', targetField: 'dependencies' },
      { sourceField: 'relations', targetField: 'relations' },
      { sourceField: 'contributors', targetField: 'contributors' },
      { sourceField: 'acceptanceCriteria', targetField: 'acceptanceCriteria' },
      { sourceField: 'origin.kind', targetField: 'origin.kind' },
      { sourceField: 'origin.channel', targetField: 'origin.channel' },
      { sourceField: 'customFieldValues.risk', targetField: 'customFieldValues.risk' },
    ])
  })

  // A role-only contributor and the statuses come back from the task text field mukuroji writes.
  test('round-trips tasks, outline, predecessors, assignments, relations, and criteria through MS Project XML', async () => {
    const file = createDeveloperExportFile('msproject', items, context, exportedAt)
    const source = await readDeveloperImportSource('msproject', fileFrom('plan.xml', new TextEncoder().encode(await file.blob.text())))
    const rows: unknown = JSON.parse(source.content)

    expect(rows).toEqual([
      { UID: '1', Name: 'Plan', WBS: '1', OutlineLevel: 1, Owner: 'user-owner', Contributors: [], Predecessors: '', Relations: '', AcceptanceCriteria: '', Schedule: { mode: 'due-date', dueDate: '2026-08-03' }, Notes: 'Line 1\nLine 2' },
      {
        UID: '2',
        Name: 'Design',
        WBS: '1.1',
        OutlineLevel: 2,
        Owner: 'user-owner',
        Contributors: [{ memberUserId: 'user-dev', plannedEffortMinutes: 120, status: 'planned' }, { jobRoleId: 'designer', status: 'in-progress' }],
        Predecessors: '',
        Relations: [{ type: 'blocks', key: '3' }],
        AcceptanceCriteria: [{ text: 'Spec reviewed', satisfied: true }, { text: 'Tests pass', satisfied: false }],
        Schedule: { mode: 'due-date', dueDate: '2026-08-03' },
        Notes: '',
      },
      { UID: '3', Name: '=Build', WBS: '1.2', OutlineLevel: 2, Owner: 'user-owner', Contributors: [], Predecessors: '2 FS +2', Relations: [{ type: 'blockedBy', key: '2' }], AcceptanceCriteria: '', Schedule: { mode: 'due-date', dueDate: '2026-08-03' }, Notes: '' },
    ])
    expect(suggestDeveloperImportMapping(source.headers).map((entry) => entry.targetField)).toEqual([
      'importKey', 'title', 'wbsNumber', 'outlineLevel', 'assigneeUserId', 'contributors', 'dependencies', 'relations', 'acceptanceCriteria', 'schedule', 'description',
    ])
    // MS Project reads the elements of a project and of a resource in schema order.
    const xml = await file.blob.text()
    expect(xml.indexOf('<SaveVersion>')).toBeLessThan(xml.indexOf('<Name>'))
    expect(xml).toContain('<Name>user-owner</Name><Type>1</Type><EmailAddress>user-owner</EmailAddress>')
  })

  test('numbers MS Project tasks over the whole export when several Teams start at WBS 1', async () => {
    const teamItems = [
      workItem({ id: 'a1', title: 'A1' }),
      workItem({ id: 'a2', title: 'A2' }),
      workItem({ id: 'b1', teamId: 'team-b', title: 'B1' }),
      workItem({ id: 'b2', teamId: 'team-b', title: 'B2' }),
    ]
    const file = createDeveloperExportFile('msproject', teamItems, {
      hierarchies: new Map([
        ['team-a', [node('a1', null, 0, '1'), node('a2', 'a1', 1, '1.1')]],
        ['team-b', [node('b1', null, 0, '1'), node('b2', 'b1', 1, '1.1')]],
      ]),
      dependencies: [],
    }, exportedAt)
    const rows = readMsProjectXml(await file.blob.text())

    expect(rows.map((row) => [row.Name, row.WBS, row.OutlineLevel])).toEqual([
      ['A1', '1', 1], ['A2', '1.1', 2], ['B1', '2', 1], ['B2', '2.1', 2],
    ])
  })

  test('qualifies a Work Item ID that two exported Teams share in every reference', async () => {
    const teamItems = [
      workItem({ id: 'x', title: 'A parent' }),
      workItem({ id: 'y', title: 'A child', relationIds: ['parent:x', 'related:x'] }),
      workItem({ id: 'x', teamId: 'team-b', title: 'B task' }),
    ]
    const rows = createDeveloperExportRows(teamItems, {
      hierarchies: new Map([
        ['team-a', [node('x', null, 0, '1'), node('y', 'x', 1, '1.1')]],
        ['team-b', [node('x', null, 0, '1')]],
      ]),
      dependencies: [{
        ...dependency('x', 'y', 0),
        predecessor: { teamId: 'team-b', workItemId: 'x' },
      }],
    })

    // Both Teams have an `x`, so import would otherwise see a duplicate key and a wrong predecessor.
    expect(rows.map((row) => [row.key, row.parentId, row.dependencies.map((entry) => entry.key), row.relations])).toEqual([
      ['team-a/x', undefined, [], []],
      ['y', 'team-a/x', ['team-b/x'], [{ type: 'related', key: 'team-a/x' }]],
      ['team-b/x', undefined, [], []],
    ])
    const msProjectRows = readMsProjectXml(await createDeveloperExportFile('msproject', teamItems, {
      hierarchies: new Map([
        ['team-a', [node('x', null, 0, '1'), node('y', 'x', 1, '1.1')]],
        ['team-b', [node('x', null, 0, '1')]],
      ]),
      dependencies: [{ ...dependency('x', 'y', 0), predecessor: { teamId: 'team-b', workItemId: 'x' } }],
    }, exportedAt).blob.text())
    expect(msProjectRows.map((row) => [row.UID, row.Name, row.Predecessors])).toEqual([
      ['1', 'A parent', ''], ['2', 'A child', '3 FS'], ['3', 'B task', ''],
    ])
  })

  test('writes acceptance criteria with line breaks or leading marks as a JSON array', async () => {
    const criteria = [
      { id: '1'.repeat(32), text: 'First line\nSecond line', satisfied: true },
      { id: '2'.repeat(32), text: '- dash kept', satisfied: false },
    ]
    const file = createDeveloperExportFile('csv', [workItem({ acceptanceCriteria: criteria })], { hierarchies: new Map(), dependencies: [] }, exportedAt)
    const text = (await file.blob.text()).replace(/^\ufeff/u, '')

    expect(text).toContain(`"${JSON.stringify([
      { text: 'First line\nSecond line', satisfied: true },
      { text: '- dash kept', satisfied: false },
    ]).replaceAll('"', '""')}"`)
  })

  test('writes each Work Item\'s origin so a re-import into another Team keeps external text marked', async () => {
    const items = [
      workItem({ id: 'external', origin: { kind: 'external-request', channel: 'form', review: { reviewedBy: 'lead', reviewedAt: '2026-07-01T00:00:00.000Z' } } }),
      workItem({ id: 'member' }),
    ]
    const empty: DeveloperExportContext = { hierarchies: new Map(), dependencies: [] }
    const csvLines = (await createDeveloperExportFile('csv', items, empty, exportedAt).blob.text()).replace(/^\ufeff/u, '').split('\r\n')
    const jsonFile = createDeveloperExportFile('json', items, empty, exportedAt)
    const source = await readDeveloperImportSource('json', fileFrom('items.json', new TextEncoder().encode(await jsonFile.blob.text())))

    expect(csvLines[1]).toContain(',external-request,form,')
    expect(csvLines[2]).toContain(',member,,')
    expect(source.headers).toContain('origin.kind')
    expect(source.headers).toContain('origin.channel')
    expect(suggestDeveloperImportMapping(source.headers)).toContainEqual({ sourceField: 'origin.channel', targetField: 'origin.channel' })
  })

  test('keeps the date constraint of a dependency by writing the cell as JSON', async () => {
    const constraint: ScheduleDependencyConstraint = { anchor: 'finish', kind: 'not-after', date: '2026-12-01' }
    const file = createDeveloperExportFile('csv', [workItem({ id: 'a' }), workItem({ id: 'b' })], {
      hierarchies: new Map(),
      dependencies: [{ ...dependency('a', 'b', 1), constraint }],
    }, exportedAt)
    const text = (await file.blob.text()).replace(/^\ufeff/u, '')

    expect(text).toContain(`"${JSON.stringify([{ key: 'a', type: 'finish-to-start', lagDays: 1, constraint }]).replaceAll('"', '""')}"`)
  })

  test('counts the import source after the request and event escaping', () => {
    expect(measureWorkItemImportContentBytes('a')).toBe(1)
    expect(measureWorkItemImportContentBytes('"')).toBe(4)
    expect(measureWorkItemImportContentBytes('\n')).toBe(3)
    expect(measureWorkItemImportContentBytes('\\')).toBe(4)
    expect(measureWorkItemImportContentBytes('あ')).toBe(3)
  })

  test('does not suggest a column whose name is longer than a mapping field accepts', () => {
    const long = `customFieldValues.${'x'.repeat(WORK_ITEM_IMPORT_MAPPING_FIELD_MAX_LENGTH)}`

    expect(suggestDeveloperImportMapping(['title', long]).map((entry) => entry.sourceField)).toEqual(['title'])
  })

  test('suggests at most as many mapping fields as an import accepts', () => {
    const headers = Array.from({ length: WORK_ITEM_IMPORT_MAPPING_MAX_ENTRIES + 50 }, (_, index) => `customFieldValues.f${index}`)

    expect(suggestDeveloperImportMapping(headers)).toHaveLength(WORK_ITEM_IMPORT_MAPPING_MAX_ENTRIES)
  })

  test('refuses a source whose escaped text exceeds the import limit', async () => {
    const quotes = '"'.repeat(WORK_ITEM_IMPORT_MAX_BYTES / 4 + 1)
    const fitting = 'a'.repeat(WORK_ITEM_IMPORT_MAX_BYTES - 1)

    await expect(readDeveloperImportSource('csv', fileFrom('quotes.csv', new TextEncoder().encode(`title\n${quotes}`))))
      .rejects.toThrow('The file is too large to import.')
    expect((await readDeveloperImportSource('csv', fileFrom('plain.csv', new TextEncoder().encode(`t\n${fitting.slice(3)}`)))).headers)
      .toEqual(['t'])
  })

  test('suggests a mapping for each custom field of a JSON export', async () => {
    const rows = [{ id: 'w1', title: 'W1', customFieldValues: { risk: 'high', labels: ['a'] } }]
    const source = await readDeveloperImportSource('json', fileFrom('items.json', new TextEncoder().encode(JSON.stringify(rows))))

    expect(source.headers).toEqual(['id', 'title', 'customFieldValues.risk', 'customFieldValues.labels'])
    expect(suggestDeveloperImportMapping(source.headers).map((entry) => entry.targetField))
      .toEqual(['importKey', 'title', 'customFieldValues.risk', 'customFieldValues.labels'])
  })

  test('suggests a mapping for JSON fields that first appear after many rows', async () => {
    const rows = [...Array.from({ length: 150 }, (_, index) => ({ id: `w${index}`, title: `W${index}` })), { id: 'late', title: 'Late', dependencies: [{ key: 'w1' }] }]
    const source = await readDeveloperImportSource('json', fileFrom('items.json', new TextEncoder().encode(JSON.stringify(rows))))

    expect(source.headers).toEqual(['id', 'title', 'dependencies'])
  })

  test('reads working-day lag and date ranges from a MS Project file', () => {
    const rows = readMsProjectXml(createMsProjectXml('Plan', [
      { key: 'a', name: 'A', outlineLevel: 1, startDate: '2026-08-03', finishDate: '2026-08-07', completed: false, ownerUserId: 'u', contributors: [], dependencies: [] },
      { key: 'b', name: 'One day', outlineLevel: 1, startDate: '2026-08-10', finishDate: '2026-08-10', completed: false, ownerUserId: 'u', contributors: [], dependencies: [] },
      { key: 'c', name: 'Gate', outlineLevel: 1, startDate: '2026-08-11', finishDate: '2026-08-11', milestone: true, completed: false, ownerUserId: 'u', contributors: [], dependencies: [] },
    ]).replace('</Tasks>', '<Task><UID>9</UID><Name>B</Name><OutlineLevel>1</OutlineLevel><PredecessorLink><PredecessorUID>1</PredecessorUID><Type>3</Type><LinkLag>-4800</LinkLag><LagFormat>7</LagFormat></PredecessorLink></Task></Tasks>'))

    expect(rows.map((row) => [row.UID, row.Predecessors, row.Schedule])).toEqual([
      ['1', '', { mode: 'date-range', startDate: '2026-08-03', endDate: '2026-08-07' }],
      // A one-day task with a start stays a range, so it can take part in a dependency.
      ['2', '', { mode: 'date-range', startDate: '2026-08-10', endDate: '2026-08-10' }],
      ['3', '', { mode: 'milestone', startDate: '2026-08-11', endDate: '2026-08-11', durationDays: 0 }],
      ['9', '1 SS -1', { mode: 'unscheduled' }],
    ])
    expect(() => readMsProjectXml('<Workbook/>')).toThrow('not MS Project XML')
  })
})

/**
 * Wraps bytes as a chosen file.
 *
 * @param name - File name.
 * @param bytes - File bytes.
 * @returns The file.
 */
function fileFrom(name: string, bytes: Uint8Array) {
  return new File([new Uint8Array(bytes)], name)
}
