import { describe, expect, test } from 'bun:test'
import type { ProjectCharterState } from '@mukuroji/contracts'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import {
  createProjectCharterDraftStore,
  createProjectCharterFormValues,
  createProjectCharterPersonCandidates,
  createProjectCharterUpdateInput,
  newerProjectCharterState,
} from '../src/projects/model/projectCharterView'
import { ProjectCharterPanel } from '../src/projects/ui/ProjectCharterPanel'
import { createTranslator } from '../src/shared/i18n/i18n'

/**
 * Creates a charter state fixture.
 *
 * @param overrides - Fields replacing the defaults.
 * @returns A charter state.
 */
function createState(overrides: Partial<ProjectCharterState> = {}): ProjectCharterState {
  return {
    teamId: 'core-team',
    projectId: 'refero',
    lifecycleState: 'active',
    charter: { tags: [], repositoryUrls: [] },
    revision: 2,
    ...overrides,
  }
}

/**
 * Renders the charter panel to static markup.
 *
 * @param state - Charter state.
 * @param permissions - Editing permissions.
 * @returns Rendered HTML.
 */
function renderPanel(
  state: ProjectCharterState,
  permissions: { canEdit: boolean; canDecideProposal: boolean },
) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <ProjectCharterPanel
        {...permissions}
        members={[{ id: 'sato@example.com', email: 'sato@example.com', name: '佐藤 花子', role: 'manager' }]}
        state={state}
        t={createTranslator('ja')}
        onReload={() => undefined}
        onSave={async () => undefined}
        onTransition={async () => undefined}
      />
    </MemoryRouter>,
  )
}

describe('ProjectCharterPanel', () => {
  test('links a Project created from a precedent to the original steps', () => {
    const html = renderPanel(
      createState({ charter: { tags: [], repositoryUrls: [], precedentProjectId: 'billing-redesign' } }),
      { canEdit: false, canDecideProposal: false },
    )

    expect(html).toContain('href="/projects/billing-redesign/precedent?teamId=core-team"')
    expect(html).toContain('元の手順を見る')
  })

  test('offers the allowed lifecycle transitions to an editor', () => {
    const html = renderPanel(createState(), { canEdit: true, canDecideProposal: false })

    expect(html).toContain('data-testid="project-lifecycle-on-hold"')
    // Closing goes through the closure screen (ADR 0130).
    expect(html).toContain('href="/projects/refero/closure?teamId=core-team"')
    expect(html).not.toContain('data-testid="project-lifecycle-proposed"')
    expect(html).toContain('data-testid="project-charter-save"')
  })

  test('leaves proposal decisions to Workspace administrators', () => {
    const html = renderPanel(
      createState({ lifecycleState: 'proposed' }),
      { canEdit: true, canDecideProposal: false },
    )

    expect(html).toContain('提案中のプロジェクトの承認や却下は Workspace 管理者が行います。')
    expect(html).toMatch(/data-testid="project-lifecycle-approved"[^>]*disabled=""|disabled=""[^>]*data-testid="project-lifecycle-approved"/u)
  })

  test('shows a read-only charter and the closed notice', () => {
    const html = renderPanel(
      createState({
        lifecycleState: 'closed',
        charter: {
          code: 'OPS-1',
          owner: { userId: 'former@example.com', displayName: '元 PM' },
          tags: [],
          repositoryUrls: [],
        },
      }),
      { canEdit: false, canDecideProposal: false },
    )

    expect(html).toContain('このプロジェクトは終結しています。新しい Issue は作成できません。')
    expect(html).toContain('憲章を編集できるのはプロジェクトマネージャーと Workspace 管理者です。')
    expect(html).toContain('元 PM')
    expect(html).not.toContain('data-testid="project-charter-save"')
    expect(html).not.toContain('data-testid="project-lifecycle-active"')
    // A viewer still reaches the retrospective of a closed Project.
    expect(html).toMatch(/data-testid="project-closure-link"[^>]*href="\/projects\/[^"]+\/closure\?teamId=/u)
  })

  test('builds a complete replacement from the form values', () => {
    expect(createProjectCharterUpdateInput({
      code: ' ops-1 ',
      purpose: '',
      description: '説明',
      ownerUserId: 'sato@example.com',
      sponsorUserId: '',
      plannedStartDate: '2026-04-01',
      plannedEndDate: '',
      tags: '基盤, 刷新、 ,社内',
      repositoryUrls: 'https://github.com/example/a\n\nhttps://github.com/example/b',
    }, 2)).toEqual({
      expectedRevision: 2,
      charter: {
        code: 'ops-1',
        description: '説明',
        ownerUserId: 'sato@example.com',
        plannedStartDate: '2026-04-01',
        tags: ['基盤', '刷新', '社内'],
        repositoryUrls: ['https://github.com/example/a', 'https://github.com/example/b'],
      },
    })
  })

  test('keeps every stored tag when the form is saved unchanged', () => {
    const charter = { tags: ['研究開発', 'R&D', '社内 基盤'], repositoryUrls: [] }
    expect(createProjectCharterUpdateInput(createProjectCharterFormValues(charter), 1).charter.tags)
      .toEqual(charter.tags)
  })

  test('restores a draft kept for the same Team and Project only', () => {
    const store = createProjectCharterDraftStore()
    const owner = {}
    store.claim('core-team', 'refero', owner)
    const values = { ...createProjectCharterFormValues({ tags: [], repositoryUrls: [] }), purpose: '下書きの目的' }
    store.write('core-team', 'refero', { revision: 2, values }, owner)

    expect(store.read('core-team', 'refero')).toEqual({ revision: 2, values })
    expect(store.read('other-team', 'refero')).toBeUndefined()
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ProjectCharterPanel
          canDecideProposal={false}
          canEdit
          initialDraft={store.read('core-team', 'refero')}
          members={[]}
          state={createState()}
          t={createTranslator('ja')}
          onReload={() => undefined}
          onSave={async () => undefined}
          onTransition={async () => undefined}
        />
      </MemoryRouter>,
    )
    expect(html).toContain('下書きの目的')

    store.write('core-team', 'refero', undefined, owner)
    expect(store.read('core-team', 'refero')).toBeUndefined()
  })

  test('ignores a replaced panel whose save completes after the Project was shown again', () => {
    const store = createProjectCharterDraftStore()
    const values = createProjectCharterFormValues({ tags: [], repositoryUrls: [] })
    const first = {}
    store.claim('core-team', 'refero', first)
    const submitted = { revision: 1, values: { ...values, purpose: '保存中' } }
    store.write('core-team', 'refero', submitted, first)

    // The Project is shown again and restores the same draft before the first save completes.
    const second = {}
    store.claim('core-team', 'refero', second)
    store.write('core-team', 'refero', undefined, first)
    expect(store.read('core-team', 'refero')).toBe(submitted)

    const newer = { revision: 1, values: { ...values, purpose: '戻って編集' } }
    store.write('core-team', 'refero', newer, second)
    store.write('core-team', 'refero', undefined, first)
    expect(store.read('core-team', 'refero')).toBe(newer)
  })

  test('lets a panel that was not replaced clear the draft its save committed', () => {
    const store = createProjectCharterDraftStore()
    const owner = {}
    store.claim('core-team', 'refero', owner)
    store.write('core-team', 'refero', {
      revision: 1,
      values: createProjectCharterFormValues({ tags: [], repositoryUrls: [] }),
    }, owner)

    store.write('core-team', 'refero', undefined, owner)

    expect(store.read('core-team', 'refero')).toBeUndefined()
  })

  test('offers active Workspace members, not only Project members, as owner and sponsor', () => {
    expect(createProjectCharterPersonCandidates([
      { memberKey: 'suzuki@example.com', email: 'suzuki@example.com', name: '鈴木 次郎', status: 'active' },
      { memberKey: 'gone@example.com', email: 'gone@example.com', name: '退職者', status: 'suspended' },
      { memberKey: 'ext@example.com', email: 'ext@example.com', status: 'active' },
    ])).toEqual([
      { id: 'ext@example.com', email: 'ext@example.com' },
      { id: 'suzuki@example.com', email: 'suzuki@example.com', name: '鈴木 次郎' },
    ])
  })
})

describe('newerProjectCharterState', () => {
  test('keeps a newer cached charter when an older save response arrives late', () => {
    const older = createState({ revision: 2 })
    const newer = createState({ revision: 3 })

    expect(newerProjectCharterState(newer, older)).toBe(newer)
    expect(newerProjectCharterState(older, newer)).toBe(newer)
    expect(newerProjectCharterState(undefined, older)).toBe(older)
  })
})
