import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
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
function renderDialog(defaults: { defaultProjectId?: string, defaultTeamId?: string }) {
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
})
