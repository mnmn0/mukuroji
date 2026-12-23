import { expect, test } from 'bun:test'
import { describeAssetCheckFailure, listPageAssets, loadPage, watchPage, type PageLoad } from './check-web-release-assets'

const html = (build: string) => `<!doctype html><link rel="icon" href="/favicon.svg">
  <script src="/theme.js"></script><script type="module" crossorigin src="/assets/index-${build}.js"></script>
  <link rel="modulepreload" href="/assets/vendor-${build}.js"><link rel="stylesheet" href="/assets/index-${build}.css">`

/** Serves one build's HTML with the files of another. */
function serve(htmlBuild: string, assetBuild: string) {
  return async (url: string) => {
    const { pathname } = new URL(url)
    if (pathname === '/') return new Response(html(htmlBuild), { headers: { 'content-type': 'text/html' } })
    if (pathname !== '/theme.js' && !pathname.includes(`-${assetBuild}.`)) return new Response('', { status: 404 })
    return new Response('', { headers: { 'content-type': pathname.endsWith('.css') ? 'text/css' : 'application/javascript' } })
  }
}

test('lists scripts, stylesheets, and preloaded modules only', () => {
  expect(listPageAssets(html('a'))).toEqual(['/theme.js', '/assets/index-a.js', '/assets/vendor-a.js', '/assets/index-a.css'])
})

test('accepts a page whose files all arrive and reports one whose files belong to another build', async () => {
  expect(await loadPage('http://web', serve('a', 'a'))).toMatchObject({ state: 'complete' })
  expect(await loadPage('http://web', serve('a', 'b'))).toEqual({ state: 'broken', reason: '/assets/index-a.js: 404' })
})

test('reports HTML served in place of a file, and a page without files', async () => {
  const page = async () => new Response(html('a'), { headers: { 'content-type': 'text/html' } })
  expect(await loadPage('http://web', page)).toEqual({ state: 'broken', reason: '/theme.js: content type text/html' })
  const empty = async () => new Response('<p>', { headers: { 'content-type': 'text/html' } })
  expect(await loadPage('http://web', empty)).toMatchObject({ state: 'broken' })
})

test('tells an outage from a broken page', async () => {
  expect(await loadPage('http://web', async () => new Response('', { status: 503 }))).toEqual({ state: 'outage', reason: '/: 503' })
  expect(await loadPage('http://web', () => Promise.reject(new TypeError('refused')))).toEqual({ state: 'outage', reason: '/: TypeError' })
})

test('summarizes a release change and fails when it was broken or not covered', async () => {
  const run = async (loads: PageLoad[]) => {
    const next = loads.values()
    let left = loads.length
    return await watchPage(async () => {
      left -= 1
      const { value } = next.next()
      if (!value) throw new Error('No load left.')
      return value
    }, () => left === 0)
  }
  const changed = await run([
    { state: 'complete', build: 'a' }, { state: 'outage', reason: '/: 503' }, { state: 'complete', build: 'b' },
  ])
  expect(changed).toMatchObject({ complete: 2, outages: 1, builds: 2, broken: [] })
  expect(changed.longestOutageMilliseconds).toBeGreaterThan(0)
  expect(describeAssetCheckFailure(changed, 2)).toBeUndefined()
  expect(describeAssetCheckFailure(changed, 3)).toContain('not covered')
  const mixed = await run([{ state: 'complete', build: 'a' }, { state: 'broken', reason: '/x.js: 404' }, { state: 'complete', build: 'b' }])
  expect(describeAssetCheckFailure(mixed, 2)).toContain('did not serve')
})
