import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ChecklistWorkItemInput } from '../src/documents/model/checklistWorkItems'
import { ChecklistWorkItemDialog } from '../src/documents/ui/ChecklistWorkItemDialog'
import { projectDirectoryFixtures } from '../src/projects/fixtures'
import { createTranslator } from '../src/shared/i18n/i18n'

const t = createTranslator('ja')

/**
 * Renders the dialog without a token, so no member request is sent.
 *
 * @param defaults - Project and Team selected first.
 * @returns The rendered markup.
 */
function renderDialog(defaults: {
  defaultProjectId?: string
  defaultTeamId?: string
  retryInput?: ChecklistWorkItemInput
}) {
  return renderToStaticMarkup(
    <ChecklistWorkItemDialog
      itemText="ベンダーに確認する"
      t={t}
      teams={projectDirectoryFixtures}
      onClose={() => undefined}
      onSubmit={async () => undefined}
      {...defaults}
    />,
  )
}

describe('ChecklistWorkItemDialog', () => {
  test('同じ Project ID が複数の Team にあるとき、指定した Team の Project を最初に選ぶ (#871)', () => {
    const html = renderDialog({ defaultProjectId: 'shared-launch', defaultTeamId: 'design-team' })

    expect(html).toContain('<option value="3" selected="">デザインチーム / 共通ローンチ</option>')
  })

  test('Team を指定しないときは、その Project ID の最初の候補を選ぶ', () => {
    const html = renderDialog({ defaultProjectId: 'shared-launch' })

    expect(html).toContain('<option value="2" selected="">コアチーム / 共通ローンチ</option>')
  })

  test('作成の結果が分からないときは、前回送った内容を変えられない形で出す (#871)', () => {
    const html = renderDialog({
      defaultProjectId: 'shared-launch',
      defaultTeamId: 'design-team',
      retryInput: {
        assigneeUserId: 'sato@example.com',
        dueDate: '2026-07-01',
        projectId: 'shared-launch',
        teamId: 'core-team',
        title: '前回のタイトル',
      },
    })

    expect(html).toContain('同じ内容で送り直します')
    expect(html).toContain('value="前回のタイトル"')
    expect(html).toContain('value="2026-07-01"')
    expect(html).toContain('<option value="2" selected="">コアチーム / 共通ローンチ</option>')
    expect(html).toMatch(/<fieldset class="contents" disabled="">/)
  })

  test('送り直す先の Project が候補にないときは、別の Project ではなく保存した宛先を出す (#871)', () => {
    const html = renderDialog({
      defaultProjectId: 'refero',
      defaultTeamId: 'core-team',
      retryInput: {
        assigneeUserId: 'sato@example.com',
        projectId: 'archived-project',
        teamId: 'core-team',
        title: '前回のタイトル',
      },
    })

    expect(html).toContain('<option value="retry" selected="">core-team / archived-project</option>')
    expect(html).not.toMatch(/<option value="\d+" selected="">/)
    expect(html).toContain('<option value="sato@example.com" selected="">sato@example.com</option>')
  })
})
