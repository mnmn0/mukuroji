import { describe, expect, test } from 'bun:test'
import {
  WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
  WORK_ITEM_SCHEMA_VERSION,
  type ResolvedWorkItemConfiguration,
  type CanonicalWorkItem,
} from '@mukuroji/contracts'
import { renderToStaticMarkup } from 'react-dom/server'
import { projectDirectoryFixtures } from '../src/projects/fixtures'
import { TeamOverviewView } from '../src/projects/ui/TeamOverviewView'
import { createTranslator } from '../src/shared/i18n/i18n'
import { createDefaultDueDateTaskSchedule } from '../src/tasks/model/taskSchedule'
import { MyTasksWorkspaceView } from '../src/workspace/ui/MyTasksWorkspaceView'
import {
  WorkspaceConfigurationLoadNotice,
  WorkspaceFocusLoadNotice,
} from '../src/workspace/ui/WorkspaceDataNotices'

const coreTeam = projectDirectoryFixtures.find((team) => team.id === 'core-team')

if (!coreTeam) {
  throw new Error('The core Team fixture is required for Workspace view tests.')
}

describe('Workspace approval Inbox', () => {
  test('uses Team configuration names for status labels on every Workspace summary surface', () => {
    const task: CanonicalWorkItem = {
      assignedProjectId: 'refero',
      assigneeUserId: 'demo@example.com',
      creatorMemberKey: 'demo@example.com',
      createdAt: '2026-07-16T00:00:00.000Z',
      customFieldValues: {},
      dueDate: '2026-01-01',
      id: 'configured-status',
      priority: 'high',
      relationIds: [],
      revision: 1,
      schedule: createDefaultDueDateTaskSchedule('2026-01-01'),
      schemaVersion: WORK_ITEM_SCHEMA_VERSION,
      source: 'dynamodb',
      statusCategory: 'started',
      teamId: 'core-team',
      title: 'Configured status task',
      updatedAt: '2026-07-16T00:00:00.000Z',
      workflowSchemaVersion: WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
      workflowStatusId: 'active',
    }
    const workItemConfigurationsByTeam: Readonly<
      Record<string, ResolvedWorkItemConfiguration>
    > = {
      'core-team': {
        configuration: {
          customFields: [],
          revision: 1,
          schemaVersion: WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
          scopeId: 'core-team',
          scopeType: 'team',
          workflow: {
            id: 'core-workflow',
            initialStatusId: 'active',
            name: 'Core workflow',
            statuses: [{
              category: 'started',
              id: 'active',
              name: 'Configured active',
              sortOrder: 0,
            }],
            transitions: [],
          },
        },
      },
    }
    const t = createTranslator('en')
    const views = [
      <TeamOverviewView
        isTeamProjectMembersLoading={false}
        t={t}
        tasks={[task]}
        team={coreTeam}
        teamProjectMembers={[]}
        teamProjectMembersFailedProjectIds={[]}
        workItemConfigurationsByTeam={workItemConfigurationsByTeam}
        onOpenTask={() => undefined}
      />,
    ]

    for (const view of views) {
      expect(renderToStaticMarkup(view)).toContain('Configured active')
    }
  })

  test('renders route-specific retry notices for Focus and Team configuration failures', () => {
    const t = createTranslator('en')
    const html = renderToStaticMarkup(
      <>
        <WorkspaceFocusLoadNotice
          hasCachedData={false}
          hasError
          onRetry={() => undefined}
          t={t}
        />
        <WorkspaceConfigurationLoadNotice
          failedTeamCount={1}
          onRetry={() => undefined}
          t={t}
          testId="focus-configuration-error"
        />
      </>,
    )

    expect(html).toContain('data-testid="workspace-focus-load-error"')
    expect(html).toContain('Affected metrics and previews are shown as —.')
    expect(html).toContain('data-testid="focus-configuration-error"')
    expect(html).toContain('>Reload</button>')
  })

  test('keeps canonical My Tasks visible when its Team configuration is unavailable', () => {
    const task: CanonicalWorkItem = {
      assignedProjectId: 'refero',
      assigneeUserId: 'demo@example.com',
      creatorMemberKey: 'demo@example.com',
      createdAt: '2026-07-16T00:00:00.000Z',
      customFieldValues: {},
      dueDate: '2099-12-31',
      id: 'configuration-unavailable',
      priority: 'high',
      relationIds: [],
      revision: 1,
      schedule: createDefaultDueDateTaskSchedule('2099-12-31'),
      schemaVersion: WORK_ITEM_SCHEMA_VERSION,
      source: 'dynamodb',
      statusCategory: 'started',
      teamId: 'core-team',
      title: '設定取得失敗中も表示するタスク',
      updatedAt: '2026-07-16T00:00:00.000Z',
      workflowSchemaVersion: WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
      workflowStatusId: 'active',
    }
    const t = createTranslator('ja')
    const html = renderToStaticMarkup(
      <>
        <WorkspaceConfigurationLoadNotice
          failedTeamCount={1}
          t={t}
          onRetry={() => undefined}
        />
        <MyTasksWorkspaceView
          configurationFailedTeamIds={['core-team']}
          configurationsByTeam={{}}
          t={t}
          tasks={[task]}
          teams={projectDirectoryFixtures}
        />
      </>,
    )

    expect(html).toContain('data-testid="my-tasks-configuration-error"')
    expect(html).toContain('data-testid="my-tasks-configuration-unavailable-column"')
    expect(html).toContain('data-testid="my-tasks-card-refero-configuration-unavailable"')
    expect(html).toContain('設定取得失敗中も表示するタスク')
    expect(html).toContain('再読み込み')
    expect(html).not.toContain('my-tasks-card-refero-configuration-unavailable-status-select')
  })
})
