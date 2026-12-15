import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTranslator } from '../src/shared/i18n/i18n'
import { WorkItemOriginNotice } from '../src/work-items/ui/WorkItemOriginNotice'

const t = createTranslator('en')

describe('Work Item origin notice', () => {
  test('shows nothing for text a member wrote', () => {
    expect(renderToStaticMarkup(<WorkItemOriginNotice origin={undefined} t={t} />)).toBe('')
    expect(renderToStaticMarkup(<WorkItemOriginNotice origin={{ kind: 'member' }} t={t} />)).toBe('')
  })

  test('asks an editor to check external text and offers the check only to editors', () => {
    const origin = { kind: 'external-request' as const, channel: 'form' as const }
    const editable = renderToStaticMarkup(<WorkItemOriginNotice onMarkReviewed={async () => 'saved' as const} origin={origin} t={t} />)
    expect(editable).toContain('This Work Item came from an external request')
    expect(editable).toContain('Request form')
    expect(editable).toContain('Text checked')
    expect(renderToStaticMarkup(<WorkItemOriginNotice origin={origin} t={t} />)).not.toContain('Text checked')
  })

  test('shows when the text was checked instead of the button', () => {
    const html = renderToStaticMarkup(<WorkItemOriginNotice
      onMarkReviewed={async () => 'saved' as const}
      origin={{ kind: 'imported', channel: 'webhook', review: { reviewedBy: 'lead', reviewedAt: '2026-06-01T00:00:00.000Z' } }}
      t={t}
    />)
    expect(html).toContain('This Work Item was copied in from another system')
    expect(html).toContain('The text has been checked.')
    expect(html).toContain('dateTime="2026-06-01T00:00:00.000Z"')
    expect(html).not.toContain('work-item-origin-mark-reviewed')
  })
})
