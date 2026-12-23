/** Longest wait for one answer; a slower one counts as an outage. */
const REQUEST_TIMEOUT_MILLISECONDS = 3_000

/** Pause between two page loads. */
const ROUND_PAUSE_MILLISECONDS = 100

/** Fetches one URL. */
type Send = (url: string) => Promise<Response>

/** Result of loading the page and everything its HTML names. */
export type PageLoad =
  /** Every file arrived. `build` identifies the HTML by the files it names. */
  | { readonly state: 'complete', readonly build: string }
  /** The Web app did not answer; the Ingress may have answered in its place. */
  | { readonly state: 'outage', readonly reason: string }
  /** The Web app answered, but without a file that its own HTML names: two builds are mixed. */
  | { readonly state: 'broken', readonly reason: string }

/** What a run of page loads saw. */
export interface AssetCheckSummary {
  /** Page loads in which every file arrived. */
  readonly complete: number
  /** Page loads without an answer. */
  readonly outages: number
  /** Longest time from the first failed page load to the next complete one, in milliseconds. */
  readonly longestOutageMilliseconds: number
  /** Different builds seen. */
  readonly builds: number
  /** Why page loads were broken, without repeats. */
  readonly broken: readonly string[]
}

/**
 * Lists the scripts, stylesheets, and preloaded modules that an HTML page loads.
 *
 * @param html - HTML of the page.
 * @returns URLs in document order.
 */
export function listPageAssets(html: string): string[] {
  const assets: string[] = []
  new HTMLRewriter()
    .on('script[src]', { element: (element) => { assets.push(element.getAttribute('src') ?? '') } })
    .on('link[href]', {
      element: (element) => {
        const relations = (element.getAttribute('rel') ?? '').toLowerCase().split(/\s+/u)
        if (relations.includes('stylesheet') || relations.includes('modulepreload')) {
          assets.push(element.getAttribute('href') ?? '')
        }
      },
    })
    .transform(html)
  return assets
}

/**
 * Loads the page once, the way a browser does right after a release change.
 *
 * @param origin - Origin of the Web app.
 * @param send - Fetches one URL.
 * @returns Whether every file arrived.
 */
export async function loadPage(origin: string, send: Send): Promise<PageLoad> {
  /**
   * Fetches one file and describes why it cannot be used.
   *
   * @param path - Path or URL.
   * @param type - Expected media type.
   * @returns The body, or the failed state.
   */
  async function read(path: string, type: RegExp): Promise<string | Exclude<PageLoad, { state: 'complete' }>> {
    try {
      const response = await send(new URL(path, origin).href)
      const body = await response.text()
      // The Web app sends this header with every answer. While no pod runs, the Ingress answers alone.
      if (!response.headers.has('content-security-policy') || response.status >= 500) {
        return { state: 'outage', reason: `${path}: ${response.status}` }
      }
      const contentType = response.headers.get('content-type') ?? 'none'
      if (response.status !== 200) return { state: 'broken', reason: `${path}: ${response.status}` }
      if (!type.test(contentType)) return { state: 'broken', reason: `${path}: content type ${contentType}` }
      return body
    } catch (error) {
      return { state: 'outage', reason: `${path}: ${error instanceof Error ? error.name : 'failed'}` }
    }
  }

  const html = await read('/', /^text\/html/u)
  if (typeof html !== 'string') return html
  const assets = listPageAssets(html)
  if (assets.length === 0) return { state: 'broken', reason: '/: the HTML names no script or stylesheet' }
  const results = await Promise.all(assets.map((path) => read(path, /^(?:application|text)\/javascript|^text\/css/u)))
  const failures = results.filter((result) => typeof result !== 'string')
  return failures.find((failure) => failure.state === 'broken')
    ?? failures[0]
    ?? { state: 'complete', build: assets.join('\n') }
}

/**
 * Loads the page repeatedly.
 *
 * @param load - Loads the page once.
 * @param isDone - Returns whether to stop after the current load.
 * @returns What the loads saw.
 */
export async function watchPage(load: () => Promise<PageLoad>, isDone: () => boolean): Promise<AssetCheckSummary> {
  const builds = new Set<string>()
  const broken = new Set<string>()
  let complete = 0
  let outages = 0
  let outageStart: number | undefined
  let longestOutageMilliseconds = 0
  do {
    const startedAt = performance.now()
    const result = await load()
    if (result.state === 'outage') {
      outages += 1
      outageStart ??= startedAt
    }
    if (outageStart !== undefined) {
      longestOutageMilliseconds = Math.max(longestOutageMilliseconds, Math.round(performance.now() - outageStart))
    }
    if (result.state === 'broken') broken.add(result.reason)
    if (result.state === 'complete') {
      complete += 1
      builds.add(result.build)
      outageStart = undefined
    }
    if (!isDone()) await Bun.sleep(ROUND_PAUSE_MILLISECONDS)
  } while (!isDone())
  return { complete, outages, longestOutageMilliseconds, builds: builds.size, broken: [...broken] }
}

/**
 * Decides whether a run shows that the HTML and its files always belonged together.
 *
 * @param summary - What the run saw.
 * @param expectedBuilds - Fewest different builds the run must have seen.
 * @returns Why the run fails, or `undefined` when it passes.
 */
export function describeAssetCheckFailure(summary: AssetCheckSummary, expectedBuilds: number): string | undefined {
  if (summary.broken.length > 0) return 'A page named files that the Web app did not serve.'
  if (summary.builds < expectedBuilds) {
    return `Saw ${summary.builds} different build(s) but expected ${expectedBuilds}, so the release change was not covered.`
  }
  return undefined
}

if (import.meta.main) {
  // Run it across a `helm upgrade` or `helm rollback` between two different builds:
  //   bun scripts/check-web-release-assets.ts <origin> <expected builds> [seconds]
  // Without a duration it stops on SIGTERM or SIGINT.
  const [origin, expected, seconds] = Bun.argv.slice(2)
  const expectedBuilds = Number(expected)
  if (!origin || !URL.canParse(origin) || !Number.isInteger(expectedBuilds) || expectedBuilds < 1) {
    console.error('Usage: bun scripts/check-web-release-assets.ts <origin> <expected builds> [seconds]')
    process.exit(2)
  }
  let stopped = false
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { stopped = true })
  const end = seconds === undefined ? Number.POSITIVE_INFINITY : performance.now() + Number(seconds) * 1_000
  const summary = await watchPage(
    () => loadPage(origin, (url) => fetch(url, {
      cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MILLISECONDS),
    })),
    () => stopped || performance.now() >= end,
  )
  console.log(JSON.stringify(summary, null, 2))
  const failure = describeAssetCheckFailure(summary, expectedBuilds)
  if (failure) console.error(failure)
  process.exit(failure ? 1 : 0)
}
