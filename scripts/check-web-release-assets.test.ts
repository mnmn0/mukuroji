import { expect, test } from 'bun:test'
import { describeAssetCheckFailure, listPageAssets, loadPage, watchPage, type PageLoad } from './check-web-release-assets'

/**
 * Builds the HTML of one build of the Web app.
 *
 * @param build - Build name, part of every versioned file name.
 * @returns The HTML.
 */
const html = (build: string) => `<!doctype html><link rel="icon" href="/favicon.svg">
  <script src="/theme.js"></script><script type="module" crossorigin src="/assets/index-${build}.js"></script>
  <link rel="modulepreload" href="/assets/vendor-${build}.js"><link rel="stylesheet" href="/assets/index-${build}.css">`

/**
 * Answers like the Web app, which sends its security headers with every status.
 *
 * @param body - Response body.
 * @param contentType - Media type of the body.
 * @param status - HTTP status.
 * @returns The response.
 */
function answer(body: string, contentType: string, status = 200) {
  return new Response(body, { status, headers: { 'content-type': contentType, 'content-security-policy': "default-src 'self'" } })
}

/**
 * Serves one build's HTML with the files of another.
 *
 * @param htmlBuild - Build of the HTML.
 * @param assetBuild - Build whose files exist.
 * @param mediaTypes - Media type to send for stylesheets and for scripts.
 * @returns Function that answers one URL.
 */
function serve(htmlBuild: string, assetBuild: string, mediaTypes = { css: 'text/css; charset=utf-8', js: 'application/javascript' }) {
  return async (url: string) => {
    const { pathname } = new URL(url)
    if (pathname === '/') return answer(html(htmlBuild), 'text/html; charset=utf-8')
    if (pathname !== '/theme.js' && !pathname.includes(`-${assetBuild}.`)) return answer('', 'text/html', 404)
    return answer('', pathname.endsWith('.css') ? mediaTypes.css : mediaTypes.js)
  }
}

test('lists scripts, stylesheets, and preloaded modules only, with what each is loaded as', () => {
  expect(listPageAssets(html('a'))).toEqual([
    { url: '/theme.js', kind: 'script' }, { url: '/assets/index-a.js', kind: 'script' },
    { url: '/assets/vendor-a.js', kind: 'script' }, { url: '/assets/index-a.css', kind: 'stylesheet' },
  ])
})

test('accepts a page whose files all arrive and reports one whose files belong to another build', async () => {
  expect(await loadPage('http://web', serve('a', 'a'))).toMatchObject({ state: 'complete' })
  expect(await loadPage('http://web', serve('a', 'b'))).toEqual({ state: 'broken', reason: '/assets/index-a.js: 404' })
})

test('reports HTML served in place of a file, and a page without files', async () => {
  const page = async () => answer(html('a'), 'text/html')
  expect(await loadPage('http://web', page)).toEqual({ state: 'broken', reason: '/theme.js: content type text/html' })
  const empty = async () => answer('<p>', 'text/html')
  expect(await loadPage('http://web', empty)).toMatchObject({ state: 'broken' })
})

test('reports a script served as a stylesheet and a stylesheet served as a script', async () => {
  const scriptAsCss = serve('a', 'a', { css: 'text/css', js: 'text/css' })
  expect(await loadPage('http://web', scriptAsCss)).toEqual({ state: 'broken', reason: '/theme.js: content type text/css' })
  const cssAsScript = serve('a', 'a', { css: 'application/javascript', js: 'application/javascript' })
  expect(await loadPage('http://web', cssAsScript))
    .toEqual({ state: 'broken', reason: '/assets/index-a.css: content type application/javascript' })
})

test('tells an outage from a broken page, and from HTML whose files did not arrive', async () => {
  expect(await loadPage('http://web', async () => new Response('', { status: 503 }))).toEqual({ state: 'outage', reason: '/: 503' })
  const ingress = async (url: string) => new URL(url).pathname === '/' ? answer(html('a'), 'text/html') : new Response('404 page not found', { status: 404 })
  // The HTML that arrived is identified the same way as in a complete load of that build.
  const complete = await loadPage('http://web', serve('a', 'a'))
  if (complete.state !== 'complete') throw new Error('The page did not load.')
  expect(await loadPage('http://web', ingress)).toEqual({ state: 'interrupted', reason: '/theme.js: 404', build: complete.build })
  expect(await loadPage('http://web', () => Promise.reject(new TypeError('refused')))).toEqual({ state: 'outage', reason: '/: TypeError' })
})

/**
 * Watches a fixed sequence of page loads.
 *
 * @param loads - Results to return, in order.
 * @returns What the watch saw.
 */
async function run(loads: PageLoad[]) {
  const next = loads.values()
  let left = loads.length
  return await watchPage(async () => {
    left -= 1
    const { value } = next.next()
    if (!value) throw new Error('No load left.')
    return value
  }, () => left === 0)
}

test('counts files that did not arrive as downtime only when the Web app stopped or changed its build', async () => {
  const a: PageLoad = { state: 'complete', build: 'a' }
  const b: PageLoad = { state: 'complete', build: 'b' }
  const interrupted: PageLoad = { state: 'interrupted', reason: '/assets/index-a.js: 503', build: 'a' }
  const interruptedNew: PageLoad = { state: 'interrupted', reason: '/assets/index-b.js: 503', build: 'b' }
  const outage: PageLoad = { state: 'outage', reason: '/: 503' }
  const changed = await run([a, interrupted, outage, b])
  expect(changed).toMatchObject({ complete: 2, outages: 1, interrupted: 1, broken: [] })
  expect(changed.longestOutageMilliseconds).toBeGreaterThan(0)
  expect((await run([a, interrupted, b])).broken).toEqual([])
  expect((await run([a, interrupted, outage, a])).broken).toEqual([])
  const served = await run([a, interrupted, a, b])
  expect(served.broken).toEqual(['/assets/index-a.js: 503, while the Web app kept serving the same build'])
  expect(describeAssetCheckFailure(served, 2)).toContain('did not serve')
  expect((await run([interrupted, a])).broken).toEqual(served.broken)
})

test('reports the HTML of the new build served without its files while the Web app never stopped', async () => {
  const a: PageLoad = { state: 'complete', build: 'a' }
  const b: PageLoad = { state: 'complete', build: 'b' }
  const interruptedOld: PageLoad = { state: 'interrupted', reason: '/assets/index-a.js: 503', build: 'a' }
  const interruptedNew: PageLoad = { state: 'interrupted', reason: '/assets/index-b.js: 503', build: 'b' }
  const served = await run([a, interruptedNew, b])
  expect(served).toMatchObject({ complete: 2, builds: 2, interrupted: 1 })
  expect(served.broken).toEqual(['/assets/index-b.js: 503, while the Web app kept serving the same build'])
  expect(describeAssetCheckFailure(served, 2)).toContain('did not serve')
  expect((await run([a, interruptedOld, interruptedNew, b])).broken).toEqual(served.broken)
  // The outage of the change excuses the old build's missing files, not the new build's after it.
  const outage: PageLoad = { state: 'outage', reason: '/: 503' }
  const afterOutage = await run([a, interruptedOld, outage, interruptedNew, b])
  expect(afterOutage).toMatchObject({ complete: 2, builds: 2, outages: 1, interrupted: 2 })
  expect(afterOutage.broken).toEqual(served.broken)
  expect(describeAssetCheckFailure(afterOutage, 2)).toContain('did not serve')
  // A second outage does not excuse them either, and neither does one that follows HTML of a build not served before.
  expect((await run([a, outage, interruptedNew, outage, b])).broken).toEqual(served.broken)
  expect((await run([a, interruptedNew, outage, b])).broken).toEqual(served.broken)
  // The same build coming back after a restart is held to the same rule.
  expect((await run([a, interruptedOld, outage, interruptedOld, outage, a])).broken)
    .toEqual(['/assets/index-a.js: 503, while the Web app kept serving the same build'])
  expect((await run([a, interruptedNew, b, interruptedOld, b])).broken).toEqual(served.broken)
})

test('fails a run that ends before a page load completes again', async () => {
  const a: PageLoad = { state: 'complete', build: 'a' }
  const b: PageLoad = { state: 'complete', build: 'b' }
  const interrupted: PageLoad = { state: 'interrupted', reason: '/assets/index-b.js: 503', build: 'b' }
  const outage: PageLoad = { state: 'outage', reason: '/: 503' }
  // Both builds were seen complete, then the new build's HTML kept arriving without its files.
  const stuck = await run([a, b, interrupted, interrupted])
  expect(stuck).toMatchObject({ complete: 2, builds: 2, broken: [], unrecovered: '/assets/index-b.js: 503' })
  expect(describeAssetCheckFailure(stuck, 2)).toContain('not seen to recover')
  expect(describeAssetCheckFailure(await run([a, b, outage]), 2)).toContain('/: 503')
  expect(describeAssetCheckFailure(await run([a, interrupted, outage]), 1)).toContain('/assets/index-b.js: 503')
  // The old build lost its files and stopped, then the new build arrived complete.
  const recovered = await run([a, { state: 'interrupted', reason: '/assets/index-a.js: 503', build: 'a' }, outage, b])
  expect(recovered.unrecovered).toBeUndefined()
  expect(describeAssetCheckFailure(recovered, 2)).toBeUndefined()
})

test('refuses a duration that is not a positive number', () => {
  for (const seconds of ['180s', '0', '-5', 'Infinity']) {
    const result = Bun.spawnSync([process.execPath, `${import.meta.dir}/check-web-release-assets.ts`, 'http://127.0.0.1:9', '2', seconds])
    expect(result.exitCode).toBe(2)
    expect(result.stderr.toString()).toContain('Usage:')
  }
})

test('summarizes a release change and fails when it was broken or not covered', async () => {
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
