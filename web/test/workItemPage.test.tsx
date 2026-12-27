import { DEFAULT_WORK_ITEM_TYPE, type CustomerImpactSignal } from '@mukuroji/contracts'
import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTranslator } from '../src/shared/i18n/i18n'
import { referoTaskFixtures } from '../src/tasks/fixtures'
import { IssueDetailPane } from '../src/issues/ui/TeamIssueDetailPane'
import { teamWorkItemConfigurationFixture } from '../src/work-items/fixtures'
import { issueCollaborationControllerFixture, teamIssueFixtures } from '../src/issues/fixtures'
import { projectDirectoryFixtures } from '../src/projects/fixtures'
import { TeamIssueScreen } from '../src/issues/ui/TeamIssueScreen'

const t = createTranslator('ja')
const [fixture] = referoTaskFixtures
if (!fixture) throw new Error('Expected a task fixture.')
const issue = { ...fixture, assignedProjectId: undefined }

/**
 * Renders the Team Work Item detail in the given layout with transport-free inputs.
 *
 * @param layout - Pane beside a list, or a page of its own.
 * @param withIssue - Whether the Work Item exists.
 * @returns Static markup of the detail.
 */
function renderDetail(layout: 'pane' | 'page', withIssue = true) {
  return renderToStaticMarkup(<IssueDetailPane
    assigneeOptions={[]}
    backLink={<a href="/teams/core-team/issues">一覧に戻る</a>}
    canAssignUnassigned={false}
    canManageExternalLinks={false}
    collaboration={issueCollaborationControllerFixture}
    configuration={teamWorkItemConfigurationFixture}
    isAiSummaryOperationPending={false}
    isRelationsLoading={false}
    {...(withIssue ? { issue } : {})}
    layout={layout}
    locale="ja"
    projects={[]}
    relationCandidates={[]}
    relations={[]}
    t={t}
    workspaceMembers={[]}
  />)
}

describe('Work Item page', () => {
  test('shows customer impact with the overview even when the type has no schedule', () => {
    const signal: CustomerImpactSignal = {
      businessValueTotal: 5,
      customerCount: 1,
      customers: [],
      openRequestCount: 1,
      prioritySignal: 'watch',
      requestCount: 1,
      requests: [],
    }
    const configuration = {
      ...teamWorkItemConfigurationFixture,
      workItemTypes: [{
        ...DEFAULT_WORK_ITEM_TYPE,
        detailSections: DEFAULT_WORK_ITEM_TYPE.detailSections.filter((section) => section !== 'schedule'),
      }],
    }
    for (const layout of ['page', 'pane'] satisfies ReadonlyArray<'page' | 'pane'>) {
      const html = renderToStaticMarkup(<IssueDetailPane
        assigneeOptions={[]}
        canAssignUnassigned={false}
        canManageExternalLinks={false}
        collaboration={issueCollaborationControllerFixture}
        configuration={configuration}
        customerImpact={signal}
        isAiSummaryOperationPending={false}
        isRelationsLoading={false}
        issue={issue}
        layout={layout}
        locale="ja"
        projects={[]}
        relationCandidates={[]}
        relations={[]}
        t={t}
        workspaceMembers={[]}
      />)
      expect(html).toContain('data-testid="customer-impact-panel"')
    }
  })

  test('puts who, when, and how the Work Item is classified in the right column', () => {
    const html = renderDetail('page')
    const aside = html.slice(html.indexOf('data-testid="work-item-page-aside"'))

    expect(html).toContain('<article')
    expect(html).toContain('一覧に戻る')
    expect(html).toContain(`<h1 class="min-w-0 break-words`)
    expect(aside).toContain('data-testid="work-item-page-group-assignment"')
    expect(aside).toContain('data-testid="work-item-page-group-schedule"')
    expect(aside).toContain('data-testid="work-item-page-group-classification"')
    // Without a session nothing reads the files or the time, so their groups stay out.
    expect(aside).not.toContain('work-item-page-group-files')
    expect(aside).not.toContain('work-item-page-group-effort')
    expect(aside).toContain('name="assigneeUserId"')
    expect(aside).toContain('name="workflowStatusId"')
    expect(aside).toContain('name="workItemTypeId"')
    // The title stays in the body, and the right column holds no title editor.
    expect(aside).not.toContain('name="title"')
    expect(html.indexOf('name="title"')).toBeLessThan(html.indexOf('data-testid="work-item-page-aside"'))
  })

  test('offers the phone-width switch with the timeline hidden until chosen', () => {
    const html = renderDetail('page')

    expect(html).toContain('aria-label="表示する内容"')
    expect(html).toContain('>時系列</button>')
    expect(html).toContain('>条件</button>')
    expect(html).toContain('>詳細</button>')
    expect(html).toMatch(/class="grid min-w-0 gap-4 max-lg:hidden" data-testid="work-item-page-body"/u)
    expect(html).toMatch(/class="grid min-w-0 gap-4 max-lg:hidden" data-testid="work-item-page-criteria"/u)
  })

  test('keeps the pane beside a list unchanged', () => {
    const html = renderDetail('pane')

    expect(html).toContain('<aside class="workbench-detail-pane')
    expect(html).not.toContain('work-item-page-aside')
    expect(html).not.toContain('一覧に戻る')
  })

  test('says the Work Item was not found instead of opening another one', () => {
    const html = renderDetail('page', false)

    expect(html).toContain('一覧に戻る')
    expect(html).toContain('この Work Item は見つからないか、表示する権限がありません。')
  })

  test('fills the screen with the open Work Item and keeps the create form reachable on it', () => {
    const [teamIssue] = teamIssueFixtures
    if (!teamIssue) throw new Error('Expected a Team Issue fixture.')
    /**
     * Renders the Team screen in the page presentation.
     *
     * @param selectedIssueId - Work Item the URL asks for.
     * @returns Static markup of the screen.
     */
    const renderScreen = (selectedIssueId?: string) => renderToStaticMarkup(
      <TeamIssueScreen
        defaultCreateIssueOpen
        issues={teamIssueFixtures}
        listBackLink={<a href="/teams/core-team/issues">一覧に戻る</a>}
        locale="ja"
        onCreateIssue={async () => undefined}
        presentation="pages"
        resolvedConfiguration={{ configuration: teamWorkItemConfigurationFixture }}
        {...(selectedIssueId ? { selectedIssueId } : {})}
        teamId="core-team"
        teams={projectDirectoryFixtures}
        userInitial="J"
      />,
    )

    const page = renderScreen(teamIssue.id)
    expect(page).toContain('data-testid="work-item-page-aside"')
    // The list stays mounted but hidden under the page, keeping its bulk operation state.
    expect(page).toMatch(new RegExp(`<div class="min-h-0 flex-1" hidden="">[\\s\\S]*data-testid="issue-row-${teamIssue.id}"`))
    expect(page).not.toContain('data-testid="team-issues-heading"')
    // A duplicate asked for on the page opens the create form there, not on the hidden list.
    expect(page).toContain('data-testid="create-issue-form"')

    const list = renderScreen()
    expect(list).toContain(`data-testid="issue-row-${teamIssue.id}"`)
    expect(list).not.toContain('data-testid="team-issue-detail-pane"')
  })

  test('reports a failed list read on the page instead of calling the Work Item missing', () => {
    const html = renderToStaticMarkup(
      <TeamIssueScreen
        issueErrorMessage="Issue を取得できませんでした。"
        issues={[]}
        listBackLink={<a href="/teams/core-team/issues">一覧に戻る</a>}
        locale="ja"
        presentation="pages"
        resolvedConfiguration={{ configuration: teamWorkItemConfigurationFixture }}
        selectedIssueId="wireframe"
        teamId="core-team"
        teams={projectDirectoryFixtures}
        userInitial="J"
      />,
    )

    expect(html).toContain('data-testid="work-item-page-list-error"')
    expect(html).toContain('Issue を取得できませんでした。')
    expect(html).toContain('一覧に戻る')
    expect(html).not.toContain('この Work Item は見つからないか')
  })

  test('lets a manager of the Work Item correct its actual dates and complete it past the Gate', () => {
    /**
     * Renders a Project Work Item whose required acceptance criterion is still open.
     *
     * @param isManager - Whether the viewer manages the Work Item's Team or Project.
     * @returns Static markup of the page.
     */
    const renderGatedPage = (isManager: boolean) => renderToStaticMarkup(<IssueDetailPane
      assigneeOptions={[]}
      canAssignUnassigned={false}
      canCorrectActualDates={() => isManager}
      canManageExternalLinks={false}
      collaboration={issueCollaborationControllerFixture}
      configuration={{ ...teamWorkItemConfigurationFixture, completionGate: { acceptanceCriteria: 'required' } }}
      isAiSummaryOperationPending={false}
      isRelationsLoading={false}
      issue={{ ...fixture, acceptanceCriteria: [{ id: 'a', text: 'Open', satisfied: false }] }}
      layout="page"
      locale="ja"
      onUpdateIssue={async () => undefined}
      projects={[]}
      relationCandidates={[]}
      relations={[]}
      t={t}
      workspaceMembers={[]}
    />)

    const manager = renderGatedPage(true)
    expect(manager).toContain('name="completionGateOverrideReason"')
    expect(manager).toContain(t('tasks.detail.actualDatesSave'))
    const member = renderGatedPage(false)
    expect(member).not.toContain('name="completionGateOverrideReason"')
    expect(member).not.toContain(t('tasks.detail.actualDatesSave'))
  })
})
