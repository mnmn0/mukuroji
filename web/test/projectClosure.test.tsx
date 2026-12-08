import { describe, expect, test } from 'bun:test'
import {
  PROJECT_RETROSPECTIVE_UNFINISHED_MAX,
  type CanonicalWorkItem,
  type ProjectDecisionEntry,
  type ProjectRaidEntry,
  type ProjectRetrospective,
} from '@mukuroji/contracts'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { SWRConfig, unstable_serialize } from 'swr'
import {
  addSavedUnfinished,
  countUnlistedUnfinished,
  createEmptyRetrospectiveLesson,
  createRetrospectiveForm,
  createRetrospectiveInput,
  draftRetrospectiveLessons,
  findMovedOutUnfinished,
  findRetrospectiveFormProblem,
  hasHiddenDecision,
  hasIncompleteLesson,
  hasRetrospectiveEntries,
  hasTooManyUnfinished,
  keepHiddenUnfinished,
  keepLockedUnfinished,
  mergeUnfinishedWorkItems,
} from '../src/projects/model/projectRetrospectiveForm'
import { ProjectDirectoryApiError } from '../src/projects/api/errors'
import { shouldRetainRetrospectiveSaveContext } from '../src/projects/mutations/useSaveProjectRetrospective'
import { useProjectClosureData } from '../src/projects/queries/useProjectClosureData'
import {
  clearClosureRefusal,
  type ClosureUnauthorizedErrors,
  listClosureSessionErrors,
  recordClosureRefusal,
} from '../src/projects/model/closureSessionErrors'
import { ProjectClosureContainer, type ProjectClosureContainerProps } from '../src/projects/ui/ProjectClosureContainer'
import { ProjectClosureView, type ProjectClosureViewProps } from '../src/projects/ui/ProjectClosureView'
import { createTranslator } from '../src/shared/i18n/i18n'
import { taskViewStorySelectedTask } from '../src/tasks/ui/TaskView.stories.fixtures'

/**
 * Creates a Work Item based on the shared story fixture.
 *
 * @param overrides - Fields that differ from the fixture.
 * @returns A canonical Work Item.
 */
function createWorkItem(overrides: Partial<CanonicalWorkItem>): CanonicalWorkItem {
  return { ...taskViewStorySelectedTask, ...overrides }
}

/** The Project's Work Items: one open, one done, one canceled. */
const workItems = [
  createWorkItem({ id: 'open', title: 'Write the manual', statusCategory: 'started' }),
  createWorkItem({ id: 'done', title: 'Ship', statusCategory: 'completed' }),
  createWorkItem({ id: 'dropped', title: 'Old idea', statusCategory: 'canceled' }),
]

/** Fields shared by the risk log entries. */
const raidBase = { impact: 3, status: 'closed', revision: 1, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z' } as const

/** Risk log with an issue, an approved and a rejected change request. */
const raidEntries: ProjectRaidEntry[] = [
  { ...raidBase, id: 'issue-1', kind: 'issue', title: 'Scope grew late' },
  {
    ...raidBase,
    id: 'cr-approved',
    kind: 'change-request',
    title: 'Move launch a week',
    decision: { outcome: 'approved', decidedAt: '2026-11-02T00:00:00.000Z', decidedByMemberId: 'pm@example.com' },
  },
  {
    ...raidBase,
    id: 'cr-rejected',
    kind: 'change-request',
    title: 'Add dark mode',
    decision: { outcome: 'rejected', decidedAt: '2026-11-02T00:00:00.000Z', decidedByMemberId: 'pm@example.com' },
  },
]

/** Fields shared by the decisions. */
const decisionBase = {
  content: 'x',
  decidedAt: '2026-11-03T00:00:00.000Z',
  origin: 'project',
  recordedByMemberId: 'pm@example.com',
  revision: 1,
  createdAt: '2026-11-03T00:00:00.000Z',
  updatedAt: '2026-11-03T00:00:00.000Z',
} as const

/** Decision log with one decision that holds and one that was withdrawn. */
const decisions: ProjectDecisionEntry[] = [
  { ...decisionBase, id: 'd-active', title: 'Release weekly', status: 'active' },
  { ...decisionBase, id: 'd-withdrawn', title: 'Use a monorepo', status: 'withdrawn' },
]

describe('retrospective form', () => {
  test('lists unfinished Work Items and keeps every saved row', () => {
    const saved: ProjectRetrospective = {
      teamId: 't',
      projectId: 'p',
      status: 'draft',
      summary: 'Late but done.',
      lessons: [],
      unfinishedWorkItems: [{ workItemId: 'open', title: 'Write the manual', disposition: 'moved', destinationProjectId: 'next' }],
      revision: 1,
      updatedAt: '2026-12-03T00:00:00.000Z',
    }
    expect(createRetrospectiveForm(saved, workItems).unfinished).toEqual([
      { workItemId: 'open', title: 'Write the manual', disposition: 'moved', destinationProjectId: 'next' },
    ])
    expect(createRetrospectiveForm(null, workItems).unfinished[0]?.disposition).toBe('left-open')
    // Once the Work Item was moved as recorded it leaves this Project, but its saved row stays.
    const afterMove = createRetrospectiveForm(saved, workItems.filter((item) => item.id !== 'open'))
    expect(afterMove.unfinished).toEqual(saved.unfinishedWorkItems.map((item) => ({ ...item, destinationProjectId: 'next' })))
    // Without Work Item read access only the saved rows are listed.
    expect(createRetrospectiveForm(saved, undefined).unfinished).toHaveLength(1)
    // A saved row whose Work Item left the Project can no longer be changed; unread Work Items lock nothing.
    /**
     * Builds the set of Work Item IDs that belong to the Project.
     *
     * @param items - Work Items of the Project.
     * @returns Their IDs.
     */
    const ids = (items: readonly { id: string }[]) => new Set(items.map((item) => item.id))
    expect([...findMovedOutUnfinished(saved, ids(workItems.filter((item) => item.id !== 'open')))]).toEqual(['open'])
    expect([...findMovedOutUnfinished(saved, ids(workItems))]).toEqual([])
    expect([...findMovedOutUnfinished(saved, undefined)]).toEqual([])
    expect([...findMovedOutUnfinished(null, new Set())]).toEqual([])
    // An edit made on a locked row before its Work Item left is replaced by the saved decision.
    const edited = { ...createRetrospectiveForm(saved, workItems), summary: 'Edited' }
    const changedRow = { ...edited, unfinished: edited.unfinished.map((row) => ({ ...row, disposition: 'cancelled' as const, destinationProjectId: '' })) }
    expect(keepLockedUnfinished(changedRow, saved, new Set(['open']))).toEqual(edited)
    expect(keepLockedUnfinished(changedRow, saved, new Set())).toBe(changedRow)
    // An edit made before the Work Items became unreadable is held back: the shown form and the
    // save keep the saved decision, the stored form keeps the edit, and closing waits for it.
    const shown = keepLockedUnfinished(mergeUnfinishedWorkItems(changedRow, undefined, saved), saved, new Set(['open']))
    expect(createRetrospectiveInput(shown, false).unfinishedWorkItems).toEqual([
      { workItemId: 'open', disposition: 'moved', destinationProjectId: 'next' },
    ])
    expect(hasHiddenDecision(changedRow, shown)).toBe(true)
    const afterSummaryEdit = keepHiddenUnfinished(changedRow, shown, { ...shown, summary: 'Edited again' })
    expect(afterSummaryEdit.summary).toBe('Edited again')
    expect(afterSummaryEdit.unfinished).toEqual(changedRow.unfinished)
    // A save response keeps the held decision even when it returns another decision for the row,
    // and the row takes the returned title.
    const response = {
      ...shown,
      unfinished: shown.unfinished.map((row) => ({ ...row, title: 'Renamed', disposition: 'left-open' as const, destinationProjectId: '' })),
    }
    expect(keepHiddenUnfinished(changedRow, shown, response).unfinished).toEqual([
      { workItemId: 'open', title: 'Renamed', disposition: 'cancelled', destinationProjectId: '' },
    ])
    // A row that is not held takes the returned title with its decision.
    expect(keepHiddenUnfinished(shown, shown, { ...shown, unfinished: shown.unfinished.map((row) => ({ ...row, title: 'Renamed' })) }).unfinished)
      .toEqual([{ workItemId: 'open', title: 'Renamed', disposition: 'moved', destinationProjectId: 'next' }])
    // Discarding keeps the shown form, so nothing is held back any more.
    expect(hasHiddenDecision(shown, shown)).toBe(false)
  })

  test('adds Work Items that load later without dropping edits, and counts those over the limit', () => {
    const edited = { ...createRetrospectiveForm(null, undefined), summary: 'Edited while Work Items failed' }
    const merged = mergeUnfinishedWorkItems(edited, workItems, null)
    expect(merged.summary).toBe('Edited while Work Items failed')
    expect(merged.unfinished.map((item) => item.workItemId)).toEqual(['open'])
    expect(mergeUnfinishedWorkItems(merged, workItems, null)).toBe(merged)
    // A row never saved leaves once its Work Item leaves the Project, so the save is not refused.
    expect(mergeUnfinishedWorkItems(merged, [], null).unfinished).toEqual([])
    // A saved row stays; without Work Item read access only saved rows stay.
    const saved: ProjectRetrospective = {
      teamId: 't',
      projectId: 'p',
      status: 'draft',
      summary: '',
      lessons: [],
      unfinishedWorkItems: [{ workItemId: 'open', title: 'Write the manual', disposition: 'left-open' }],
      revision: 1,
      updatedAt: '2026-12-03T00:00:00.000Z',
    }
    expect(mergeUnfinishedWorkItems(merged, [], saved)).toBe(merged)
    expect(mergeUnfinishedWorkItems(merged, undefined, saved)).toBe(merged)
    expect(mergeUnfinishedWorkItems(merged, undefined, null).unfinished).toEqual([])

    const many = Array.from({ length: 103 }, (_, index) => createWorkItem({ id: `w${index}`, title: `W${index}`, statusCategory: 'started' }))
    const full = createRetrospectiveForm(null, many)
    expect(full.unfinished).toHaveLength(100)
    expect(countUnlistedUnfinished(full, many)).toBe(3)
  })

  test('drafts change lessons from issues and approved change requests, keep lessons from active decisions, once', () => {
    const form = createRetrospectiveForm(null, [])
    const drafts = draftRetrospectiveLessons(form, raidEntries, decisions)
    expect(drafts.map((lesson) => [lesson.kind, lesson.text, lesson.evidence[0]?.id])).toEqual([
      ['change', 'Scope grew late', 'issue-1'],
      ['change', 'Move launch a week', 'cr-approved'],
      ['keep', 'Release weekly', 'd-active'],
    ])
    expect(draftRetrospectiveLessons({ ...form, lessons: drafts }, raidEntries, decisions)).toEqual([])
  })

  test('builds the save body without blank lessons and flags a move without a destination', () => {
    const form = createRetrospectiveForm(null, workItems)
    const blank = createEmptyRetrospectiveLesson('keep')
    const withMove = {
      ...form,
      summary: '  Done. ',
      lessons: [blank, { ...createEmptyRetrospectiveLesson('change'), text: ' Plan docs earlier ' }],
      unfinished: form.unfinished.map((item) => ({ ...item, disposition: 'moved' as const })),
    }
    expect(findRetrospectiveFormProblem(withMove)).toBe('missing-destination')
    expect(createRetrospectiveInput(withMove, true)).toEqual({
      summary: 'Done.',
      lessons: [{ kind: 'change', text: 'Plan docs earlier', evidence: [] }],
      unfinishedWorkItems: [{ workItemId: 'open', disposition: 'moved', destinationProjectId: '' }],
      confirmed: true,
    })
  })
  test('counts a lesson with evidence but no text as unfinished, and ignores a blank one', () => {
    const form = createRetrospectiveForm(null, workItems)
    const blank = createEmptyRetrospectiveLesson('change')
    expect(hasIncompleteLesson({ ...form, lessons: [blank] })).toBe(false)
    expect(hasIncompleteLesson({ ...form, lessons: [{ ...blank, evidence: [{ kind: 'decision', id: 'd1', label: 'Decision' }] }] })).toBe(true)
  })

  test('tells a decision on a hidden row apart from a hidden row left open', () => {
    const form = createRetrospectiveForm(null, workItems)
    const shown = { ...form, unfinished: [] }
    expect(hasHiddenDecision(form, shown)).toBe(false)
    const decided = { ...form, unfinished: form.unfinished.map((item) => ({ ...item, disposition: 'cancelled' as const })) }
    expect(hasHiddenDecision(decided, shown)).toBe(true)
    expect(hasHiddenDecision(decided, decided)).toBe(false)
  })

  test('adds rows only a later revision has, with their saved decisions, and keeps the form decisions', () => {
    const form = createRetrospectiveForm(null, workItems)
    const decided = { ...form, unfinished: form.unfinished.map((item) => ({ ...item, disposition: 'cancelled' as const })) }
    const latest: ProjectRetrospective = {
      teamId: 't',
      projectId: 'p',
      status: 'draft',
      summary: 'Other.',
      lessons: [],
      unfinishedWorkItems: [
        { workItemId: 'open', title: 'Write the manual', disposition: 'left-open' },
        { workItemId: 'elsewhere', title: 'Other row', disposition: 'moved', destinationProjectId: 'next' },
      ],
      revision: 2,
      updatedAt: '2026-12-06T00:00:00.000Z',
    }
    expect(addSavedUnfinished(decided, latest).unfinished).toEqual([
      { workItemId: 'open', title: 'Write the manual', disposition: 'cancelled', destinationProjectId: '' },
      { workItemId: 'elsewhere', title: 'Other row', disposition: 'moved', destinationProjectId: 'next' },
    ])
    expect(addSavedUnfinished(decided, null)).toBe(decided)
    // A full form makes room by dropping rows only listed from the Work Items and left open.
    const full = {
      ...form,
      unfinished: Array.from({ length: PROJECT_RETROSPECTIVE_UNFINISHED_MAX }, (_, index) => ({
        workItemId: `w${index}`,
        title: `W${index}`,
        disposition: index === PROJECT_RETROSPECTIVE_UNFINISHED_MAX - 1 ? 'cancelled' as const : 'left-open' as const,
        destinationProjectId: '',
      })),
    }
    const merged = addSavedUnfinished(full, latest).unfinished
    expect(merged).toHaveLength(PROJECT_RETROSPECTIVE_UNFINISHED_MAX)
    expect(merged.map((item) => item.workItemId)).toContain(`w${PROJECT_RETROSPECTIVE_UNFINISHED_MAX - 1}`)
    expect(merged.slice(-2).map((item) => item.workItemId)).toEqual(['open', 'elsewhere'])
    expect(hasTooManyUnfinished({ ...full, unfinished: merged })).toBe(false)
    // When every row holds a decision, nothing gives way: every row stays and the save is held.
    const decidedFull = { ...full, unfinished: full.unfinished.map((item) => ({ ...item, disposition: 'cancelled' as const })) }
    const overflow = addSavedUnfinished(decidedFull, latest)
    expect(overflow.unfinished).toHaveLength(PROJECT_RETROSPECTIVE_UNFINISHED_MAX + 2)
    expect(overflow.unfinished.slice(-2).map((item) => item.workItemId)).toEqual(['open', 'elsewhere'])
    expect(hasTooManyUnfinished(overflow)).toBe(true)
    // Listing the Work Items again never cuts off rows already on the form.
    const savedAll: ProjectRetrospective = {
      ...latest,
      unfinishedWorkItems: overflow.unfinished.map((item) => ({ workItemId: item.workItemId, title: item.title, disposition: item.disposition })),
    }
    expect(mergeUnfinishedWorkItems(overflow, workItems, savedAll).unfinished).toHaveLength(PROJECT_RETROSPECTIVE_UNFINISHED_MAX + 2)
    const held = renderView({ hasTooManyUnfinished: true })
    expect(held).toContain('data-testid="project-closure-too-many-unfinished"')
    expect(held).toMatch(/disabled=""[^>]*data-testid="project-closure-save-draft"|data-testid="project-closure-save-draft"[^>]*disabled=""/u)
    expect(held).toMatch(/disabled=""[^>]*data-testid="project-closure-confirm"|data-testid="project-closure-confirm"[^>]*disabled=""/u)
  })

  test('treats rows listed from the Work Items as no entries before the first save', () => {
    const form = createRetrospectiveForm(null, workItems)
    expect(form.unfinished).toHaveLength(1)
    expect(hasRetrospectiveEntries(form)).toBe(false)
    expect(hasRetrospectiveEntries({ ...form, unfinished: [] })).toBe(false)
    expect(hasRetrospectiveEntries({ ...form, summary: ' Done ' })).toBe(true)
    expect(hasRetrospectiveEntries({ ...form, unfinished: form.unfinished.map((item) => ({ ...item, disposition: 'cancelled' as const })) })).toBe(true)
  })
})

/**
 * Renders the closure screen with defaults.
 *
 * @param overrides - Props that differ from the defaults.
 * @returns Rendered HTML.
 */
function renderView(overrides: Partial<ProjectClosureViewProps> = {}) {
  const props: ProjectClosureViewProps = {
    projectName: 'Refero',
    isClosed: false,
    canEdit: true,
    savedStatus: { kind: 'none' },
    form: createRetrospectiveForm(null, workItems),
    tags: '',
    isDirty: false,
    isBusy: false,
    hasMissingDestination: false,
    hasTooManyUnfinished: false,
    lockedUnfinishedIds: new Set<string>(),
    hasIncompleteLesson: false,
    evidenceOptions: [],
    destinationOptions: [],
    recordsLoaded: true,
    recordsUnavailable: false,
    unlistedUnfinishedCount: 0,
    workItemsUnavailable: false,
    workItemsStale: false,
    onReloadRecords: () => undefined,
    overviewHref: '/projects/refero/overview?teamId=core-team',
    t: createTranslator('ja'),
    onFormChange: () => undefined,
    onTagsChange: () => undefined,
    onDraftFromRecords: () => undefined,
    onAddLesson: () => undefined,
    onSave: () => undefined,
    onClose: () => undefined,
    onLoadLatest: () => undefined,
    ...overrides,
  }
  return renderToStaticMarkup(<MemoryRouter><ProjectClosureView {...props} /></MemoryRouter>)
}

describe('ProjectClosureView', () => {
  test('warns that closing without a confirmed retrospective leaves the precedent unreviewed', () => {
    const html = renderView()
    expect(html).toContain('終結とふりかえり')
    expect(html).toContain('次は変えること')
    expect(html).toContain('次も続けること')
    expect(html).toContain('終わっていない仕事（1 件）')
    expect(html).toContain('前例に「当時の確認なし」と出ます')
    expectCloseEnabled(html)
  })

  test('holds closing until edits are saved and shows who confirmed', () => {
    const html = renderView({ isDirty: true, savedStatus: { kind: 'confirmed', by: '佐藤 花子', at: '2026/12/3 10:00' } })
    expect(html).toContain('佐藤 花子 が 2026/12/3 10:00 に確認済み')
    expect(html).toContain('保存していない変更があります')
    expect(html).toMatch(/disabled=""[^>]*data-testid="project-closure-close"|data-testid="project-closure-close"[^>]*disabled=""/u)
  })

  test('says when the records or Work Items could not be read', () => {
    const html = renderView({ recordsLoaded: false, recordsUnavailable: true, unlistedUnfinishedCount: 3, workItemsUnavailable: true })
    expect(html).toContain('ほかに 3 件の終わっていない仕事')
    expect(html).toContain('data-testid="project-closure-records-reload"')
    expect(html).toContain('data-testid="project-closure-work-items-unavailable"')
    expect(html).toContain('data-testid="project-closure-work-items-reload"')
    expect(html).toMatch(/data-testid="project-closure-draft"[^>]*disabled=""|disabled=""[^>]*data-testid="project-closure-draft"/u)
  })

  test('keeps the list read earlier when a later read fails, and offers to read it again', () => {
    const html = renderView({ workItemsStale: true })
    expect(html).toContain('data-testid="project-closure-work-items-stale"')
    expect(html).toContain('data-testid="project-closure-work-items-stale-reload"')
    expect(html).toContain('前に読んだ一覧を表示しています')
    expect(html).not.toContain('data-testid="project-closure-work-items-unavailable"')
  })

  test('shows a saved destination that can no longer be chosen', () => {
    const base = createRetrospectiveForm(null, workItems)
    const form = { ...base, unfinished: base.unfinished.map((row) => ({ ...row, disposition: 'moved' as const, destinationProjectId: 'archived-project' })) }
    const html = renderView({ form, destinationOptions: [{ id: 'other', name: 'Other' }] })
    expect(html).toMatch(/<option disabled="" value="archived-project" selected="">archived-project（今は選べない Project）<\/option>|<option disabled="" selected="" value="archived-project">/u)
    expect(renderView({ form: { ...form, unfinished: form.unfinished.map((row) => ({ ...row, destinationProjectId: 'other' })) }, destinationOptions: [{ id: 'other', name: 'Other' }] }))
      .not.toContain('今は選べない Project')
  })

  test('asks for the text of a lesson that cites records before saving', () => {
    const html = renderView({ hasIncompleteLesson: true, isDirty: true })
    expect(html).toContain('data-testid="project-closure-incomplete-lesson"')
    expect(html).toMatch(/disabled=""[^>]*data-testid="project-closure-save-draft"|data-testid="project-closure-save-draft"[^>]*disabled=""/u)
    expect(html).toMatch(/disabled=""[^>]*data-testid="project-closure-confirm"|data-testid="project-closure-confirm"[^>]*disabled=""/u)
  })

  test('offers to load the latest version after a conflict', () => {
    const html = renderView({ message: { kind: 'error', text: '競合', action: 'load-latest' } })
    expect(html).toContain('data-testid="project-closure-load-latest"')
    expect(renderView({ message: { kind: 'error', text: '失敗' } })).not.toContain('data-testid="project-closure-load-latest"')
  })

  test('shows the latest saved version next to the form after a conflict', () => {
    const latestRetrospective: ProjectRetrospective = {
      teamId: 'core-team',
      projectId: 'refero',
      status: 'draft',
      summary: '別の人のまとめ',
      lessons: [{ kind: 'keep', text: '週次で確かめる', evidence: [{ kind: 'decision', id: 'd1', label: '週次レビュー' }] }],
      unfinishedWorkItems: [{ workItemId: 'w1', title: '残りの移行', disposition: 'moved', destinationProjectId: 'other' }],
      revision: 2,
      updatedAt: '2026-12-05T00:00:00.000Z',
    }
    const html = renderView({ latestRetrospective, latestTags: 'サポート', destinationOptions: [{ id: 'other', name: 'Other' }] })
    expect(html).toContain('data-testid="project-closure-latest"')
    expect(html).toContain('別の人のまとめ')
    expect(html).toContain('次も続けること: 週次で確かめる')
    expect(html).toContain('決定 週次レビュー')
    expect(html).toContain('残りの移行: 別のプロジェクトへ移す（Other）')
    expect(html).toContain('サポート')
    expect(renderView()).not.toContain('data-testid="project-closure-latest"')
  })

  test('shows a saved row whose Work Item left the Project read-only', () => {
    const form = createRetrospectiveForm(null, workItems)
    const workItemId = form.unfinished[0]?.workItemId ?? ''
    const locked = renderView({ form, lockedUnfinishedIds: new Set([workItemId]) })
    expect(locked).toContain('data-testid="project-closure-unfinished-locked"')
    expect(locked).toMatch(/<select[^>]*aria-label="[^"]*の行き先"[^>]*disabled=""/u)
    // While the Work Items are unread, the row is locked under the shared notice only.
    const unread = renderView({ form, workItemsUnavailable: true, lockedUnfinishedIds: new Set([workItemId]) })
    expect(unread).toMatch(/<select[^>]*aria-label="[^"]*の行き先"[^>]*disabled=""/u)
    expect(unread).not.toContain('data-testid="project-closure-unfinished-locked"')
    const open = renderView({ form })
    expect(open).not.toContain('data-testid="project-closure-unfinished-locked"')
    expect(open).not.toMatch(/<select[^>]*disabled=""/u)
  })

  test('does not show a list that could not be read as an empty one', () => {
    const empty = { ...createRetrospectiveForm(null, []), unfinished: [] }
    const unread = renderView({ form: empty, workItemsUnavailable: true })
    expect(unread).toContain('data-testid="project-closure-work-items-unavailable"')
    expect(unread).not.toContain('data-testid="project-closure-unfinished-empty"')
    expect(renderView({ form: empty })).toContain('data-testid="project-closure-unfinished-empty"')
  })

  test('lets a viewer read without actions', () => {
    const html = renderView({ canEdit: false })
    expect(html).not.toContain('data-testid="project-closure-actions"')
    expect(html).not.toContain('data-testid="project-closure-draft"')
  })
})

describe('ProjectClosureContainer', () => {
  /**
   * Renders the container with a fixed set of loaded data.
   *
   * @param initialRetrospective - Saved retrospective, or null before the first save.
   * @param currentWorkItems - The Project's Work Items, or `'unread'` when they could not be read.
   * @param projectWorkItemIds - IDs of the Project's Work Items with archived ones, when given.
   * @returns Static HTML.
   */
  const renderContainer = (
    initialRetrospective: ProjectRetrospective | null,
    currentWorkItems: readonly CanonicalWorkItem[] | 'unread' = workItems,
    projectWorkItemIds?: ReadonlySet<string>,
  ) => {
    const props: ProjectClosureContainerProps = {
      projectName: 'Refero',
      isClosed: false,
      canEdit: true,
      initialRetrospective,
      workItems: currentWorkItems === 'unread' ? undefined : currentWorkItems,
      ...(projectWorkItemIds ? { projectWorkItemIds } : {}),
      recordsUnavailable: false,
      recordsLoaded: true,
      onReloadRecords: () => undefined,
      initialTags: '',
      raidEntries: [],
      decisions: [],
      evidenceOptions: [],
      destinationOptions: [],
      overviewHref: '/projects/refero',
      locale: 'ja',
      t: createTranslator('ja'),
      onSaveRetrospective: () => Promise.reject(new Error('not used')),
      initialCharterRevision: 1,
      onSaveTags: () => Promise.reject(new Error('not used')),
      onClose: () => Promise.resolve(undefined),
      onLoadLatest: () => Promise.reject(new Error('not used')),
      isConflict: () => false,
    }
    return renderToStaticMarkup(<MemoryRouter><ProjectClosureContainer {...props} /></MemoryRouter>)
  }

  test('locks a saved row whose Work Item left the Project, and every row while Work Items are unread', () => {
    const saved: ProjectRetrospective = {
      teamId: 'core-team',
      projectId: 'refero',
      status: 'draft',
      summary: '',
      lessons: [],
      unfinishedWorkItems: [{ workItemId: 'gone', title: 'Moved away', disposition: 'moved', destinationProjectId: 'next' }],
      revision: 1,
      updatedAt: '2026-12-03T00:00:00.000Z',
    }
    /**
     * Counts the disabled select boxes in rendered markup.
     *
     * @param html - Rendered markup.
     * @returns The number of disabled select boxes.
     */
    const disabledSelects = (html: string) => [...html.matchAll(/<select[^>]*disabled=""/gu)].length
    // The saved row left the Project; the listed Work Item can still be decided.
    const listed = renderContainer(saved)
    expect(listed).toContain('data-testid="project-closure-unfinished-locked"')
    expect(disabledSelects(listed)).toBe(2)
    expect(listed.match(/<select/gu)?.length).toBe(3)
    // Unread Work Items lock every row shown, under the shared notice.
    const unread = renderContainer(saved, 'unread')
    expect(unread).toContain('data-testid="project-closure-work-items-unavailable"')
    expect(unread).not.toContain('data-testid="project-closure-unfinished-locked"')
    expect(disabledSelects(unread)).toBe(2)
    // An archived Work Item is not listed but still belongs to the Project, so its row stays changeable.
    const archived = renderContainer(saved, workItems, new Set([...workItems.map((item) => item.id), 'gone']))
    expect(archived).not.toContain('data-testid="project-closure-unfinished-locked"')
    expect(disabledSelects(archived)).toBe(0)
  })

  test('holds closing until unfinished Work Items added since the last save are saved', () => {
    const saved: ProjectRetrospective = {
      teamId: 'core-team',
      projectId: 'refero',
      status: 'draft',
      summary: '',
      lessons: [],
      unfinishedWorkItems: [],
      revision: 1,
      updatedAt: '2026-12-03T00:00:00.000Z',
    }
    const withSaved = renderContainer(saved)
    expect(withSaved).toContain('保存していない変更があります')
    expect(withSaved).toMatch(/disabled=""[^>]*data-testid="project-closure-close"|data-testid="project-closure-close"[^>]*disabled=""/u)

    const withoutSaved = renderContainer(null)
    expect(withoutSaved).not.toContain('保存していない変更があります')
    expectCloseEnabled(withoutSaved)
  })
})

describe('closure data session boundary', () => {
  /** Shows which Work Items the closure data hands to the screen, and whether it stopped waiting. */
  function ClosureWorkItems(props: { accessToken: string }) {
    const data = useProjectClosureData(props.accessToken, 'core-team', 'refero', true)
    return <p>{data.workItemsSettled ? 'settled' : 'waiting'}{data.workItemsStale ? '-stale' : ''}:{(data.workItems ?? []).map((item) => item.id).join(',')}</p>
  }

  /**
   * Renders the hook against a seeded SWR cache.
   *
   * @param accessToken - Session the screen reads with.
   * @param entries - Cached Work Item reads, by session.
   * @returns Static HTML.
   */
  const renderWith = (accessToken: string, entries: Record<string, object>) => {
    const cache = new Map<string, object>(Object.entries(entries).map(([token, state]) => [
      unstable_serialize(['project-closure-work-items', token, 'refero']),
      state,
    ]))
    return renderToStaticMarkup(<SWRConfig value={{ provider: () => cache }}><ClosureWorkItems accessToken={accessToken} /></SWRConfig>)
  }
  const teamItem = createWorkItem({ id: 'mine', teamId: 'core-team', statusCategory: 'started' })
  const otherItem = createWorkItem({ id: 'earlier', teamId: 'core-team', statusCategory: 'started' })

  test('never hands over Work Items another session read', () => {
    expect(renderWith('token-b', { 'token-a': { data: [otherItem] } })).toContain('waiting:')
    expect(renderWith('token-b', { 'token-a': { data: [otherItem] }, 'token-b': { data: [teamItem] } })).toContain('settled:mine')
    const failed = renderWith('token-b', {
      'token-a': { data: [otherItem] },
      'token-b': { error: new ProjectDirectoryApiError(403, 'forbidden') },
    })
    expect(failed).toContain('settled:')
    expect(failed).not.toContain('earlier')
  })

  test('stops handing over a list read earlier once access is lost, but keeps it through a transient failure', () => {
    const denied = renderWith('token-b', { 'token-b': { data: [teamItem], error: new ProjectDirectoryApiError(403, 'forbidden') } })
    expect(denied).toContain('settled:')
    expect(denied).not.toContain('mine')
    expect(renderWith('token-b', { 'token-b': { data: [teamItem], error: new ProjectDirectoryApiError(503, 'retry') } }))
      .toContain('settled-stale:mine')
    expect(renderWith('token-b', { 'token-b': { data: [teamItem] } })).toContain('settled:mine')
  })

  test('offers readable Work Items as lesson evidence, and stops once access is lost', () => {
    /** Shows the evidence a lesson can cite. */
    function ClosureEvidence() {
      const data = useProjectClosureData('token-b', 'core-team', 'refero', true)
      return <p>evidence:{data.evidenceOptions.map((option) => `${option.kind}:${option.id}`).join(',')}</p>
    }
    /**
     * Renders the evidence against a seeded Work Item read.
     *
     * @param state - Cached Work Item read of the session.
     * @returns Static HTML.
     */
    const renderEvidence = (state: object) => {
      const cache = new Map<string, object>([[unstable_serialize(['project-closure-work-items', 'token-b', 'refero']), state]])
      return renderToStaticMarkup(<SWRConfig value={{ provider: () => cache }}><ClosureEvidence /></SWRConfig>)
    }
    const otherTeamItem = createWorkItem({ id: 'other-team', teamId: 'other-team', statusCategory: 'started' })
    const readable = renderEvidence({ data: [teamItem, otherTeamItem] })
    expect(readable).toContain('work-item:mine')
    expect(readable).not.toContain('work-item:other-team')
    expect(renderEvidence({ data: [teamItem], error: new ProjectDirectoryApiError(403, 'forbidden') })).not.toContain('work-item:')
  })

  test('stops offering a log read earlier once a read of it is refused, but keeps it through a transient failure', () => {
    /** Shows the logged evidence and whether the logs are available. */
    function ClosureLogs() {
      const data = useProjectClosureData('token-b', 'core-team', 'refero', true)
      return <p>{data.recordsUnavailable ? 'unavailable' : 'available'}:{data.evidenceOptions.map((option) => `${option.kind}:${option.id}`).join(',')}:{data.raidEntries.length}</p>
    }
    /**
     * Renders the logs against a seeded risk log read and a readable decision log.
     *
     * @param state - Cached risk log read of the session.
     * @returns Static HTML.
     */
    const renderLogs = (state: object) => {
      const cache = new Map<string, object>([
        [unstable_serialize(['project-raid-log', 'token-b', 'core-team', 'refero']), state],
        [unstable_serialize(['project-decision-log', 'token-b', 'core-team', 'refero']), { data: { entries: decisions } }],
      ])
      return renderToStaticMarkup(<SWRConfig value={{ provider: () => cache }}><ClosureLogs /></SWRConfig>)
    }
    const log = { entries: raidEntries }
    expect(renderLogs({ data: log })).toContain('raid:issue-1')
    const refused = renderLogs({ data: log, error: new ProjectDirectoryApiError(403, 'forbidden') })
    expect(refused).toContain('unavailable:')
    expect(refused).not.toContain('raid:')
    expect(refused).toContain(`:0</p>`)
    expect(renderLogs({ data: log, error: new ProjectDirectoryApiError(503, 'retry') })).toContain('raid:issue-1')
  })

  test('keeps only saved rows when the Work Items cannot be read', () => {
    const saved: ProjectRetrospective = {
      teamId: 'core-team',
      projectId: 'refero',
      status: 'draft',
      summary: '',
      lessons: [],
      unfinishedWorkItems: [{ workItemId: 'kept', disposition: 'left-open', title: 'Saved row' }],
      revision: 1,
      updatedAt: '2026-12-03T00:00:00.000Z',
    }
    const form = createRetrospectiveForm(saved, [createWorkItem({ id: 'mine', teamId: 'core-team', statusCategory: 'started' })])
    expect(form.unfinished.map((row) => row.workItemId)).toEqual(['kept', 'mine'])
    expect(mergeUnfinishedWorkItems(form, undefined, saved).unfinished.map((row) => row.workItemId)).toEqual(['kept'])
  })

  test('keeps the decision on a row hidden while the Work Items cannot be read, through other edits', () => {
    const saved: ProjectRetrospective = {
      teamId: 'core-team',
      projectId: 'refero',
      status: 'draft',
      summary: '',
      lessons: [],
      unfinishedWorkItems: [{ workItemId: 'kept', disposition: 'left-open', title: 'Saved row' }],
      revision: 1,
      updatedAt: '2026-12-03T00:00:00.000Z',
    }
    const readable = [createWorkItem({ id: 'mine', teamId: 'core-team', statusCategory: 'started' })]
    const built = createRetrospectiveForm(saved, readable)
    const stored = {
      ...built,
      unfinished: built.unfinished.map((row) => row.workItemId === 'mine' ? { ...row, disposition: 'cancelled' as const } : row),
    }
    // Access is lost: the unsaved row is hidden, and a lesson is added on the shown form.
    const shown = mergeUnfinishedWorkItems(stored, undefined, saved)
    expect(shown.unfinished.map((row) => row.workItemId)).toEqual(['kept'])
    const held = keepHiddenUnfinished(stored, shown, { ...shown, summary: 'edited while denied' })
    expect(mergeUnfinishedWorkItems(held, undefined, saved).unfinished.map((row) => row.workItemId)).toEqual(['kept'])
    // A save response that brings the hidden row back (another manager saved it meanwhile) keeps
    // the held decision and takes the returned title.
    const response = {
      ...shown,
      unfinished: [...shown.unfinished, { workItemId: 'mine', title: 'Renamed', disposition: 'left-open' as const, destinationProjectId: '' }],
    }
    expect(keepHiddenUnfinished(stored, shown, response).unfinished.find((row) => row.workItemId === 'mine'))
      .toEqual({ workItemId: 'mine', title: 'Renamed', disposition: 'cancelled', destinationProjectId: '' })
    // Access is back: the hidden row returns with its decision, next to the edit.
    const restored = mergeUnfinishedWorkItems(held, readable, saved)
    expect(restored.summary).toBe('edited while denied')
    expect(restored.unfinished.map((row) => [row.workItemId, row.disposition])).toEqual([['kept', 'left-open'], ['mine', 'cancelled']])
  })
})

describe('closure session errors', () => {
  const unauthorized = new ProjectDirectoryApiError(401, 'Unauthorized')

  test('keeps a 401 when another read succeeds in the same update', () => {
    // React applies the queued updates of one batch in order: the Work Items refusal, then the
    // decision log success.
    const batch = [
      (current: ClosureUnauthorizedErrors) => recordClosureRefusal(current, 'work-items', unauthorized),
      (current: ClosureUnauthorizedErrors) => clearClosureRefusal(current, 'decision-log'),
    ]
    const kept = batch.reduce<ClosureUnauthorizedErrors>((current, update) => update(current), {})
    // The reads' own errors are gone once the refused read's cache is dropped; the guard still
    // gets the kept 401.
    expect(listClosureSessionErrors([undefined, undefined, undefined, undefined], kept)).toContain(unauthorized)
    // Only a success of the same read clears it.
    const cleared = clearClosureRefusal(kept, 'work-items')
    expect(cleared).toEqual({})
    expect(listClosureSessionErrors([undefined, undefined, undefined, undefined], cleared)).not.toContain(unauthorized)
  })

  test('keeps only a 401, and leaves the state as it is otherwise', () => {
    const empty: ClosureUnauthorizedErrors = {}
    expect(recordClosureRefusal(empty, 'raid-log', new ProjectDirectoryApiError(403, 'Forbidden'))).toBe(empty)
    expect(recordClosureRefusal(empty, 'raid-log', new ProjectDirectoryApiError(404, 'Not found'))).toBe(empty)
    expect(clearClosureRefusal(empty, 'raid-log')).toBe(empty)
    expect(recordClosureRefusal(empty, 'retrospective', unauthorized)).toEqual({ retrospective: unauthorized })
  })
})

describe('retrospective save retry', () => {
  test('reuses the Idempotency-Key only when the save may have reached the server', () => {
    expect(shouldRetainRetrospectiveSaveContext(new TypeError('Failed to fetch'))).toBeTrue()
    expect(shouldRetainRetrospectiveSaveContext(new ProjectDirectoryApiError(503, 'retry'))).toBeTrue()
    expect(shouldRetainRetrospectiveSaveContext(new ProjectDirectoryApiError(409, 'changed'))).toBeFalse()
    expect(shouldRetainRetrospectiveSaveContext(new ProjectDirectoryApiError(400, 'invalid'))).toBeFalse()
  })
})

/**
 * Asserts that the close button is rendered and enabled, so a missing button fails too.
 *
 * @param html - Rendered HTML.
 */
function expectCloseEnabled(html: string) {
  const button = /<button[^>]*data-testid="project-closure-close"[^>]*>/u.exec(html)?.[0]
  expect(button).toBeDefined()
  expect(button).not.toContain('disabled=""')
}
