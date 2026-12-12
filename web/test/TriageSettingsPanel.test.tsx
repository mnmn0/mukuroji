import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { createTranslator } from '../src/shared/i18n/i18n'
import { triageConfigurationFixture } from '../src/triage/fixtures'
import { parseOwnerStrategy } from '../src/triage/model/configurationDraft'
import { TriageSettingsPanel } from '../src/triage/ui/TriageSettingsPanel'

describe('TriageSettingsPanel', () => {
  test('rejects malformed non-empty owner strategies instead of treating them as unowned', () => {
    expect(parseOwnerStrategy('fixed')).toBeUndefined()
    expect(parseOwnerStrategy('unowned')).toEqual({ type: 'unowned' })
    expect(parseOwnerStrategy('fixed:user@example.com')).toEqual({
      ownerUserId: 'user@example.com',
      type: 'fixed',
    })
  })

  test('renders the configured bulk action checkboxes in a compact policy section', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <TriageSettingsPanel
          canManage
          configuration={{
            ...triageConfigurationFixture,
            allowedBulkActions: ['assign', 'snooze'],
          }}
          t={createTranslator('en')}
        />
      </MemoryRouter>,
    )

    expect(html).toContain('Bulk actions')
    expect(html).toContain('href="/request-forms"')
    expect(html).toContain('name="allowedBulkActions"')
    expect(html).toMatch(/name="allowedBulkActions" checked="" value="assign"/u)
    expect(html).toContain('value="decline"')
    expect(html).not.toMatch(/name="allowedBulkActions" checked="" value="decline"/u)
    expect(html).toMatch(/name="allowedBulkActions" checked="" value="snooze"/u)
  })

  test('disables bulk action checkboxes in the read-only settings projection', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <TriageSettingsPanel
          canManage={false}
          configuration={triageConfigurationFixture}
          t={createTranslator('ja')}
        />
      </MemoryRouter>,
    )

    expect(html).toContain('一括操作')
    expect(html).toContain('<fieldset class="grid grid-cols-3')
    expect(html).toContain('disabled=""')
  })
})
