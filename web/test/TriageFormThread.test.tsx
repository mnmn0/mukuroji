import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTranslator } from '../src/shared/i18n/i18n'
import { TriageFormThread } from '../src/triage/ui/TriageFormThread'

describe('TriageFormThread', () => {
  test('shows requester replies and opens only scan-approved attachments', () => {
    const html = renderToStaticMarkup(
      <TriageFormThread
        locale="en"
        t={createTranslator('en')}
        thread={{
          kind: 'ready',
          answers: [{
            fieldId: 'details',
            label: { en: 'Details' },
            options: [],
            value: 'x'.repeat(9_000) + 'END-OF-ANSWER',
          }],
          attachments: [
            { contentType: 'image/png', fieldId: 'f', fileName: 'screen.png', id: 'a1', scanStatus: 'available', sizeBytes: 10 },
            { contentType: 'application/pdf', fieldId: 'f', fileName: 'invoice.pdf', id: 'a2', scanStatus: 'blocked', sizeBytes: 10 },
          ],
          messages: [
            { body: 'Which browser?', createdAt: '2026-08-09T01:00:00.000Z', direction: 'internal', id: 'm1', source: 'internal' },
            { body: 'Safari 18 on macOS.', createdAt: '2026-08-09T02:00:00.000Z', direction: 'requester', id: 'm2', source: 'web' },
          ],
          formDefaultLocale: 'en',
          onOpenAttachment: async () => undefined,
        }}
      />,
    )

    expect(html).toContain('END-OF-ANSWER')
    expect(html).toContain('Safari 18 on macOS.')
    expect(html).toContain('Which browser?')
    expect(html).toContain('screen.png')
    expect(html).toContain('invoice.pdf')
    expect(html.match(/<button/g)).toHaveLength(1)
  })

  test('renders nothing when the request has no replies or files', () => {
    expect(renderToStaticMarkup(
      <TriageFormThread
        locale="ja"
        t={createTranslator('ja')}
        thread={{ kind: 'ready', answers: [], attachments: [], formDefaultLocale: 'ja', messages: [], onOpenAttachment: async () => undefined }}
      />,
    )).toBe('')
  })

  test('shows a retry instead of an empty thread when loading fails', () => {
    const html = renderToStaticMarkup(
      <TriageFormThread locale="en" t={createTranslator('en')} thread={{ kind: 'error', onRetry: () => undefined }} />,
    )
    expect(html).toContain('Could not load the answers and replies.')
    expect(html).toContain('Retry')
  })
})
