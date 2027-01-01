import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { DEFAULT_WORK_ITEM_TYPE, type WorkItemConfiguration } from '@mukuroji/contracts'
import { teamIssueFixtures } from '../src/issues/fixtures'
import { projectDirectoryFixtures } from '../src/projects/fixtures'
import { TeamIssueScreen } from '../src/issues/ui/TeamIssueScreen'
import {
  teamWorkItemConfigurationFixture,
} from '../src/work-items/fixtures'

describe('Team Issue task-view presentation', () => {

  test('makes the open Work Item read-only when its scope is not writable', () => {
    const writableIssue = teamIssueFixtures[0]
    const readOnlyIssue = teamIssueFixtures[1]
    if (!writableIssue || !readOnlyIssue) {
      throw new Error('Expected two Team Issue fixtures.')
    }
    const html = renderToStaticMarkup(
      <TeamIssueScreen
        canMutateIssue={(issue) => issue.id === writableIssue.id}
        issues={[writableIssue, readOnlyIssue]}
        locale="ja"
        onSelectIssue={() => undefined}
        onUpdateIssue={async () => undefined}
        resolvedConfiguration={{ configuration: teamWorkItemConfigurationFixture }}
        selectedIssueId={readOnlyIssue.id}
        teamId="core-team"
        teams={projectDirectoryFixtures}
        userInitial="J"
      />,
    )

    expect(html).toContain('<fieldset class="contents" disabled="">')
    expect(html).toContain('data-testid="team-issue-detail-pane"')
  })

  test('keeps the Work Item Type control when a type omits the overview section', () => {
    const issue = teamIssueFixtures[0]
    if (!issue) throw new Error('Expected one Team Issue fixture.')
    const configuration = {
      ...teamWorkItemConfigurationFixture,
      workItemTypes: [{
        ...DEFAULT_WORK_ITEM_TYPE,
        defaultWorkflowId: teamWorkItemConfigurationFixture.workflow.id,
        detailSections: ['workflow', 'description', 'overview'],
      }],
    } satisfies WorkItemConfiguration
    const overviewlessConfiguration = {
      ...configuration,
      workItemTypes: [{
        ...configuration.workItemTypes[0]!,
        detailSections: ['workflow', 'description'],
      }],
    } satisfies WorkItemConfiguration
    const overviewlessHtml = renderToStaticMarkup(
      <TeamIssueScreen
        issues={[issue]}
        locale="ja"
        onSelectIssue={() => undefined}
        onUpdateIssue={async () => undefined}
        resolvedConfiguration={{ configuration: overviewlessConfiguration }}
        selectedIssueId={issue.id}
        teamId="core-team"
        teams={projectDirectoryFixtures}
        userInitial="J"
      />,
    )

    expect(overviewlessHtml).toContain('data-testid="team-issue-detail-work-item-type"')
    expect(overviewlessHtml).toContain('name="workItemTypeId"')
  })

  test('keeps Team create destinations inside server-authorized Project scopes', () => {
    const team = projectDirectoryFixtures.find((candidate) => candidate.id === 'core-team')
    const writableProject = team?.projects.find((project) => project.id === 'refero')
    if (!writableProject) throw new Error('Expected the Refero Project fixture.')
    const html = renderToStaticMarkup(
      <TeamIssueScreen
        canCreateUnassignedIssue={false}
        createIssueProjects={[writableProject]}
        defaultCreateIssueOpen
        locale="ja"
        onCreateIssue={async () => undefined}
        resolvedConfiguration={{ configuration: teamWorkItemConfigurationFixture }}
        teamId="core-team"
        teams={projectDirectoryFixtures}
        userInitial="J"
      />,
    )

    expect(html).toContain('<option value="refero" selected="">Refero</option>')
    expect(html).not.toContain('<option value="">未アサイン</option>')
    expect(html).not.toContain('<option value="product-roadmap">')
  })
})
