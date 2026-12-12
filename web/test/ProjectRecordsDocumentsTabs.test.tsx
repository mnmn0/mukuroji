import { describe, expect, test } from 'bun:test'
import type { ProjectDecisionCandidate, ProjectDecisionEntry } from '@mukuroji/contracts'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { documentSummaryFixtures } from '../src/documents/fixtures'
import type { ProjectActionItem } from '../src/documents/model/projectActionItems'
import { decisionPrefillFromSelection, toProjectDecisionEntryInput, toProjectDecisionFormValues } from '../src/projects/model/projectDecisionForm'
import { listProjectTeams } from '../src/projects/model/projectTabs'
import { projectDirectoryFixtures } from '../src/projects/fixtures'
import { ProjectTeamChoice } from '../src/projects/ui/ProjectTeamChoice'
import { ProjectDecisionCandidatesPanel } from '../src/projects/ui/ProjectDecisionCandidatesSection'
import { ProjectDocumentsView, type ProjectDocumentsViewProps } from '../src/projects/ui/ProjectDocumentsView'
import { createTranslator } from '../src/shared/i18n/i18n'
import { createWorkItemSearchPath } from '../src/shared/routing/paths'

const t = createTranslator('ja')

/** A decision recorded from a Document, shown above the list. */
const documentDecision: ProjectDecisionEntry = {
  id: 'decision-1',
  title: 'リリースは 12 月 15 日にする',
  content: '定例で決めた。',
  decidedAt: '2026-12-01T05:00:00.000Z',
  status: 'active',
  origin: 'document',
  recordedByMemberId: 'sato@example.com',
  revision: 1,
  createdAt: '2026-12-01T05:10:00.000Z',
  updatedAt: '2026-12-01T05:10:00.000Z',
}
const project = { teamId: 'core-team', id: 'refero', name: 'Refero' }

const slackCandidate: ProjectDecisionCandidate = {
  id: 'cand1',
  kind: 'slack-message',
  title: 'リリースは火曜に決定',
  text: 'リリースは火曜に決定\n理由は QA の空き',
  url: 'https://acme.slack.com/archives/C1/p1',
  place: '#refero',
  authorName: 'Aki',
  occurredAt: '2026-12-02T00:00:00.000Z',
}

/**
 * Renders the decision candidates panel with the given candidates and permission.
 *
 * @param candidates - Candidates to show, or undefined while loading.
 * @param canEdit - Whether the viewer may record and dismiss.
 * @returns Static markup.
 */
function renderCandidates(candidates: readonly ProjectDecisionCandidate[] | undefined, canEdit: boolean) {
  return renderToStaticMarkup(
    <ProjectDecisionCandidatesPanel
      canEdit={canEdit}
      formatDateTime={(value) => value.slice(0, 10)}
      hasLoadError={false}
      project={project}
      t={t}
      onDismiss={async () => undefined}
      onReload={() => undefined}
      {...(candidates ? { candidates } : {})}
    />,
  )
}

const actionItem: ProjectActionItem = {
  documentId: 'doc-1',
  documentTitle: '定例 12/1',
  blockId: 'b1',
  itemId: 'i1',
  text: '見積もりを送る',
  dueDate: '2026-11-30',
  canEditDocument: true,
}

/**
 * Renders the documents tab with defaults that the test overrides.
 *
 * @param overrides - Props that differ from the defaults.
 * @returns Static markup.
 */
function renderDocuments(overrides: Partial<ProjectDocumentsViewProps> = {}) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <ProjectDocumentsView
        actionItems={[]}
        actionItemsState="ready"
        decisions={[]}
        decisionsFailed={false}
        decisionsLoading={false}
        documents={[]}
        documentsState="ready"
        formatDate={(value) => value.slice(0, 10)}
        hasMoreDocuments={false}
        isCreatingPage={false}
        isLoadingMoreDocuments={false}
        memberLabel={(memberKey) => `name:${memberKey}`}
        failedActionItemPages={0}
        missingActionItemPages={0}
        t={t}
        today="2026-12-03"
        workItemPath={createWorkItemSearchPath}
        onLoadMoreDocuments={() => undefined}
        onMakeWorkItem={() => undefined}
        onRetry={() => undefined}
        onRetryActionItems={() => undefined}
        onRetryDecisions={() => undefined}
        {...overrides}
      />
    </MemoryRouter>,
  )
}

describe('decision candidates on the records tab', () => {
  test('shows nothing while there are no candidates', () => {
    expect(renderCandidates(undefined, true)).toBe('')
    expect(renderCandidates([], true)).toBe('')
  })

  test('lets members record or dismiss each candidate and open its source', () => {
    const html = renderCandidates([slackCandidate], true)
    expect(html).toContain('決定の候補')
    expect(html).toContain('#refero')
    expect(html).toContain('確かめて記録')
    expect(html).toContain('見送る')
    expect(html).toContain('href="https://acme.slack.com/archives/C1/p1"')
  })

  test('lets viewers only open the source', () => {
    const html = renderCandidates([slackCandidate], false)
    expect(html).not.toContain('確かめて記録')
    expect(html).not.toContain('見送る')
    expect(html).toContain('href="https://acme.slack.com/archives/C1/p1"')
  })
})

describe('documents tab', () => {
  test('hides the waiting section when nothing waits', () => {
    expect(renderDocuments()).not.toContain('data-testid="project-documents-pending"')
  })

  test('says action items are still being read once the Documents are listed', () => {
    expect(renderDocuments({ actionItemsState: 'loading' })).toContain('data-testid="project-documents-action-items-loading"')
    expect(renderDocuments({ actionItemsState: 'loading', documentsState: 'loading' }))
      .not.toContain('data-testid="project-documents-action-items-loading"')
    expect(renderDocuments()).not.toContain('data-testid="project-documents-action-items-loading"')
  })

  test('says action items are still being read even when decisions are already shown', () => {
    const html = renderDocuments({ actionItemsState: 'loading', decisions: [documentDecision] })
    expect(html).toContain('data-testid="project-documents-pending"')
    expect(html).toContain('data-testid="project-documents-action-items-loading"')
  })

  test('marks overdue action items and offers a Work Item only to editors', () => {
    const html = renderDocuments({
      actionItems: [
        actionItem,
        { ...actionItem, itemId: 'i2', text: '議事録を共有', canEditDocument: false, dueDate: undefined },
        { ...actionItem, itemId: 'i3', text: 'API を直す', workItemId: 'WI-1' },
      ],
    })
    expect(html).toContain('data-testid="project-documents-pending"')
    expect(html.match(/data-testid="project-documents-make-work-item"/gu)).toHaveLength(1)
    expect(html).toContain(`href="${createWorkItemSearchPath('WI-1').replaceAll('&', '&amp;')}"`)
    expect(html).toContain('2026-11-30')
  })

  test('tells about pages it could not read even when no action item was found, with a retry for failed reads', () => {
    const partial = renderDocuments({ failedActionItemPages: 1, missingActionItemPages: 2 })
    expect(partial).toContain('data-testid="project-documents-action-items-partial"')
    expect(partial).toContain('再読み込み')
    const skippedOnly = renderDocuments({ failedActionItemPages: 0, missingActionItemPages: 2 })
    expect(skippedOnly).toContain('data-testid="project-documents-action-items-partial"')
    expect(skippedOnly).not.toContain('再読み込み')
  })

  test('says when decisions could not be read, with a retry', () => {
    expect(renderDocuments()).not.toContain('data-testid="project-documents-decisions-error"')
    const failed = renderDocuments({ decisionsFailed: true })
    expect(failed).toContain('data-testid="project-documents-decisions-error"')
    expect(failed).toContain('文書から記録した決定を読めませんでした。')
    expect(failed).toContain('再読み込み')
  })

  test('lists Documents newest first and leaves out archived ones', () => {
    const [first, second] = documentSummaryFixtures
    const html = renderDocuments({
      documents: [
        { ...first, id: 'old', title: 'Old page', updatedAt: '2026-11-01T00:00:00.000Z' },
        { ...second, id: 'new', title: 'New page', updatedAt: '2026-12-01T00:00:00.000Z' },
        { ...second, id: 'gone', title: 'Archived page', archivedAt: '2026-12-01T00:00:00.000Z' },
      ],
    })
    const shown = [...html.matchAll(/(New page|Old page|Archived page)/g)].map((match) => match[1])
    expect(shown).toEqual(['New page', 'Old page'])
  })

  test('does not call the Project empty while more Documents remain to read (#871)', () => {
    const html = renderDocuments({ hasMoreDocuments: true })

    expect(html).not.toContain('このプロジェクトのドキュメントはまだありません。')
    expect(html).toContain('ここまでに読んだ中にはこのプロジェクトのドキュメントがありません。')
    expect(html).toContain('data-testid="project-documents-action-items-unscanned"')
    expect(renderDocuments()).toContain('このプロジェクトのドキュメントはまだありません。')
    expect(renderDocuments()).not.toContain('data-testid="project-documents-action-items-unscanned"')
  })

  test('shows the create button only when the viewer can create pages', () => {
    expect(renderDocuments()).not.toContain('data-testid="project-documents-create-page"')
    expect(renderDocuments({ onCreatePage: () => undefined })).toContain('data-testid="project-documents-create-page"')
  })
})

describe('recording a decision from selected text', () => {
  test('uses the first selected line as the title and the selection as the content', () => {
    expect(decisionPrefillFromSelection('\n  採用: DynamoDB  \n理由は運用コスト', '設計メモ')).toEqual({
      title: '採用: DynamoDB',
      content: '\n  採用: DynamoDB  \n理由は運用コスト',
    })
  })

  test('cuts the selection to the UTF-16 length the decision log accepts without splitting an emoji', () => {
    // With the leading "a", the 200th UTF-16 unit falls in the middle of an emoji.
    const prefill = decisionPrefillFromSelection(`a${'😀'.repeat(150)}`, '設計メモ')
    expect(prefill.title).toBe(`a${'😀'.repeat(99)}`)
  })

  test('falls back to the Document title without a selection', () => {
    expect(decisionPrefillFromSelection(undefined, '設計メモ')).toEqual({ title: '設計メモ' })
  })
})

describe('choosing the Team of a Project tab', () => {
  test('offers each Team that lists the Project when the link names none', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ProjectTeamChoice
          options={listProjectTeams(projectDirectoryFixtures, 'shared-launch')}
          projectId="shared-launch"
          t={t}
          tab="records"
        />
      </MemoryRouter>,
    )
    expect(html).toContain('href="/projects/shared-launch/records?teamId=core-team"')
    expect(html).toContain('href="/projects/shared-launch/records?teamId=design-team"')
  })

  test('says the Project was not found when no readable Team lists it', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ProjectTeamChoice options={[]} projectId="missing" t={t} tab="documents" />
      </MemoryRouter>,
    )
    expect(html).toContain(t('projects.tabs.notFound'))
    expect(html).not.toContain('<a ')
  })
})

describe('recording a decision from a candidate', () => {
  test('keeps the suggested instant when the time is left as shown', () => {
    const decidedAt = '2026-11-01T06:30:00.000Z'
    const values = toProjectDecisionFormValues(undefined, { title: 't', content: 'c', decidedAt })
    expect(toProjectDecisionEntryInput(values, 'project').decidedAt).toBe(decidedAt)
    expect(toProjectDecisionEntryInput({ ...values, decidedAtLocal: '2026-10-31T10:00' }, 'project').decidedAt)
      .not.toBe(decidedAt)
  })
})
