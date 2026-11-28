import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { reloadSlackIngestStatus } from '../src/features/slack-ingest/mutations/useSlackIngestChanges'
import { SlackIngestPanel } from '../src/features/slack-ingest/ui/SlackIngestPanel'
import { slackIngestStatusFixture, slackIngestTeamsFixture } from '../src/features/slack-ingest/fixtures'
import { createTranslator } from '../src/shared/i18n/i18n'

describe('Slack ingest status reload', () => {
  test('reports a failed load instead of resolving like SWR revalidation', async () => {
    const stored: unknown[] = []
    expect(await reloadSlackIngestStatus(
      () => Promise.reject(new Error('network down')),
      async (status) => { stored.push(status) },
    )).toBe(false)
    expect(stored).toEqual([])
    expect(await reloadSlackIngestStatus(
      async () => slackIngestStatusFixture,
      async (status) => { stored.push(status) },
    )).toBe(true)
    expect(stored).toEqual([slackIngestStatusFixture])
  })

  test('shows that the status may be out of date with a retry', () => {
    const html = renderToStaticMarkup(
      <SlackIngestPanel
        status={slackIngestStatusFixture}
        hasLoadError={false}
        hasReloadError
        hasOperationError={false}
        teams={slackIngestTeamsFixture}
        t={createTranslator('en')}
        onReload={() => {}}
        onSaveRetention={async () => true}
        onSetTarget={async () => true}
      />,
    )
    expect(html).toContain('may be out of date')
    expect(html).toContain('data-testid="slack-ingest-connection"')
  })
})
