import { afterEach, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { SWRConfig, unstable_serialize } from 'swr'
import {
  reloadSlackIngestStatus,
  useSlackIngestChanges,
  type SlackIngestChanges,
} from '../src/features/slack-ingest/mutations/useSlackIngestChanges'
import { SlackIngestPanel } from '../src/features/slack-ingest/ui/SlackIngestPanel'
import { slackIngestStatusFixture, slackIngestTeamsFixture } from '../src/features/slack-ingest/fixtures'
import { createTranslator } from '../src/shared/i18n/i18n'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

/**
 * Renders the change hook once with a loaded status and returns its actions.
 *
 * @returns The hook's status and actions.
 */
function renderChanges(): SlackIngestChanges {
  let changes: SlackIngestChanges | undefined
  /** Captures the hook's result. */
  function Probe() {
    changes = useSlackIngestChanges('token')
    return null
  }
  renderToStaticMarkup(
    <SWRConfig value={{
      provider: () => new Map(),
      revalidateOnMount: false,
      fallback: { [unstable_serialize(['slack-ingest-status', 'token'])]: slackIngestStatusFixture },
    }}>
      <Probe />
    </SWRConfig>,
  )
  if (!changes) throw new Error('The Slack ingest changes were not rendered.')
  return changes
}

/**
 * Replaces fetch with a server whose status read fails until `statusFails` reaches zero.
 *
 * @param statusFails - Status reads that fail before one succeeds.
 * @param otherRetention - Retention another administrator saves after the first save.
 * @returns The requests seen, as `METHOD path idempotency-key`.
 */
function stubServer(statusFails: number, otherRetention?: number): string[] {
  const requests: string[] = []
  let failures = statusFails
  let retentionDays = slackIngestStatusFixture.retentionDays
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const key = new Headers(init?.headers).get('Idempotency-Key') ?? ''
    requests.push(`${method} ${new URL(String(input), 'https://example.test').pathname} ${key}`.trim())
    if (method === 'GET') {
      if (failures > 0) {
        failures -= 1
        return new Response(JSON.stringify({ code: 'Unavailable', message: 'down' }), { status: 503 })
      }
      return Response.json({ ...slackIngestStatusFixture, retentionDays })
    }
    if (String(input).endsWith('/target')) return Response.json(slackIngestStatusFixture.channels[0])
    const body: unknown = JSON.parse(String(init?.body))
    if (typeof body === 'object' && body !== null && 'retentionDays' in body && typeof body.retentionDays === 'number') {
      retentionDays = otherRetention ?? body.retentionDays
    }
    return Response.json({ retentionDays, settingsRevision: 3 })
  }) as typeof fetch
  return requests
}

describe('Slack ingest changes after a failed reload', () => {
  test('a saved retention whose reload fails keeps the draft, and the retry only reloads', async () => {
    const requests = stubServer(1)
    const changes = renderChanges()
    expect(await changes.saveRetention(30)).toBe(false)
    // Saving again would send the revision read before the save and conflict.
    expect(await changes.saveRetention(30)).toBe(true)
    expect(requests.filter((request) => request.startsWith('PUT'))).toHaveLength(1)
    expect(requests.filter((request) => request.startsWith('GET'))).toHaveLength(2)
  })

  test('a retry that finds another administrator\'s retention keeps the draft to save again', async () => {
    const requests = stubServer(1, 60)
    const changes = renderChanges()
    expect(await changes.saveRetention(30)).toBe(false)
    // The reload shows 60 days, not the 30 entered, so the draft stays.
    expect(await changes.saveRetention(30)).toBe(false)
    expect(await changes.saveRetention(30)).toBe(true)
    expect(requests.filter((request) => request.startsWith('PUT'))).toHaveLength(2)
  })

  test('a reload after the failed one ends the reload-only retry, so the next save is sent', async () => {
    const requests = stubServer(1)
    const changes = renderChanges()
    expect(await changes.saveRetention(30)).toBe(false)
    changes.reload()
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Another administrator may have changed the retention since, so the save is sent again.
    expect(await changes.saveRetention(30)).toBe(true)
    expect(requests.filter((request) => request.startsWith('PUT'))).toHaveLength(2)
  })

  test('a retention save that did not reach the server is sent again with the same key', async () => {
    const requests: string[] = []
    let putFails = 1
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      requests.push(`${method} ${new Headers(init?.headers).get('Idempotency-Key') ?? ''}`.trim())
      if (method === 'PUT' && putFails > 0) {
        putFails -= 1
        return new Response(JSON.stringify({ code: 'Unavailable', message: 'down' }), { status: 503 })
      }
      return method === 'GET' ? Response.json(slackIngestStatusFixture) : Response.json({})
    }) as typeof fetch
    const changes = renderChanges()
    expect(await changes.saveRetention(30)).toBe(false)
    expect(await changes.saveRetention(30)).toBe(true)
    const puts = requests.filter((request) => request.startsWith('PUT'))
    expect(puts).toHaveLength(2)
    expect(puts[0]).toBe(puts[1])
  })

  test('a saved channel target whose reload fails keeps the draft until the retry loads', async () => {
    const requests = stubServer(1)
    const changes = renderChanges()
    const channel = slackIngestStatusFixture.channels[0]!
    expect(await changes.setTarget(channel, null)).toBe(false)
    expect(await changes.setTarget(channel, null)).toBe(true)
    expect(requests.filter((request) => request.startsWith('PUT'))).toHaveLength(2)
    expect(requests.filter((request) => request.startsWith('GET'))).toHaveLength(2)
  })
})

describe('Slack ingest status reload', () => {
  test('reports a failed load instead of resolving like SWR revalidation', async () => {
    const stored: unknown[] = []
    expect(await reloadSlackIngestStatus(
      () => Promise.reject(new Error('network down')),
      async (status) => { stored.push(status) },
    )).toBeUndefined()
    expect(stored).toEqual([])
    expect(await reloadSlackIngestStatus(
      async () => slackIngestStatusFixture,
      async (status) => { stored.push(status) },
    )).toEqual(slackIngestStatusFixture)
    expect(stored).toEqual([slackIngestStatusFixture])
  })

  test('does not store a response that a later reload overtook', async () => {
    const stored: unknown[] = []
    expect(await reloadSlackIngestStatus(
      async () => slackIngestStatusFixture,
      async (status) => { stored.push(status) },
      () => false,
    )).toEqual(slackIngestStatusFixture)
    expect(stored).toEqual([])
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
