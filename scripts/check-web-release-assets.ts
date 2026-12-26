/** Longest wait for one answer; a slower one counts as an outage. */
const REQUEST_TIMEOUT_MILLISECONDS = 3_000

/** Pause between two page loads. */
const ROUND_PAUSE_MILLISECONDS = 100

/** Fetches one URL. */
type Send = (url: string) => Promise<Response>

/** Kind of file a page loads, which decides the media type it has to arrive with. */
type PageAssetKind = 'script' | 'stylesheet'

/** Media type each kind of file has to arrive with. */
const ASSET_MEDIA_TYPES: Readonly<Record<PageAssetKind, RegExp>> = {
  script: /^(?:application|text)\/javascript\s*(?:;|$)/u,
  stylesheet: /^text\/css\s*(?:;|$)/u,
}

/** One file an HTML page loads. */
export interface PageAsset {
  /** Path or URL as the HTML names it. */
  readonly url: string
  /** What the browser loads it as. */
  readonly kind: PageAssetKind
}

/** Result of loading the page and everything its HTML names. */
export type PageLoad =
  | {
      /** Every file arrived. */
      readonly state: 'complete'
      /** Identifies the HTML by the files it names. */
      readonly build: string
    }
  | {
      /** The Web app did not answer; the Ingress may have answered in its place. */
      readonly state: 'outage'
      /** Path and status, or error name, of the answer that was missing. */
      readonly reason: string
    }
  | {
      /** The Web app sent the HTML and then stopped answering before all its files arrived. */
      readonly state: 'interrupted'
      /** Path and status, or error name, of the first file that did not arrive. */
      readonly reason: string
      /** Identifies the HTML that arrived by the files it names. */
      readonly build: string
    }
  | {
      /** The Web app answered, but without a file that its own HTML names: two builds are mixed. */
      readonly state: 'broken'
      /** Path and what was wrong with its answer. */
      readonly reason: string
    }

/** A page load that failed while one file was read. */
type FailedRead = Extract<PageLoad, { state: 'outage' | 'broken' }>

/** What a run of page loads saw. */
export interface AssetCheckSummary {
  /** Page loads in which every file arrived. */
  readonly complete: number
  /** Page loads without an answer. */
  readonly outages: number
  /** Page loads whose HTML arrived but whose files did not, because the Web app stopped answering. */
  readonly interrupted: number
  /** Longest time from the first failed page load to the next complete one, in milliseconds. */
  readonly longestOutageMilliseconds: number
  /** Different builds seen. */
  readonly builds: number
  /** Why page loads were broken, without repeats. */
  readonly broken: readonly string[]
  /**
   * Reason of the first failed page load after the last complete one, when the run ended before a
   * page load completed again; `undefined` when the last outage or interruption was followed by one.
   */
  readonly unrecovered?: string
}

/**
 * Lists the scripts, stylesheets, and preloaded modules that an HTML page loads.
 *
 * @param html - HTML of the page.
 * @returns Files in document order.
 */
export function listPageAssets(html: string): PageAsset[] {
  const assets: PageAsset[] = []
  new HTMLRewriter()
    .on('script[src]', { element: (element) => { assets.push({ url: element.getAttribute('src') ?? '', kind: 'script' }) } })
    .on('link[href]', {
      element: (element) => {
        const relations = (element.getAttribute('rel') ?? '').toLowerCase().split(/\s+/u)
        const kind = relations.includes('stylesheet') ? 'stylesheet' : relations.includes('modulepreload') ? 'script' : undefined
        if (kind) assets.push({ url: element.getAttribute('href') ?? '', kind })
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
  async function read(path: string, type: RegExp): Promise<string | FailedRead> {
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

  const html = await read('/', /^text\/html\s*(?:;|$)/u)
  if (typeof html !== 'string') return html
  const assets = listPageAssets(html)
  if (assets.length === 0) return { state: 'broken', reason: '/: the HTML names no script or stylesheet' }
  const results = await Promise.all(assets.map(({ url, kind }) => read(url, ASSET_MEDIA_TYPES[kind])))
  const failures = results.filter((result) => typeof result !== 'string')
  const broken = failures.find((failure) => failure.state === 'broken')
  if (broken) return broken
  const build = assets.map(({ url }) => url).join('\n')
  const [unanswered] = failures
  if (unanswered) return { state: 'interrupted', reason: unanswered.reason, build }
  return { state: 'complete', build }
}

/**
 * Loads the page repeatedly.
 *
 * An interrupted load is part of the allowed downtime in two cases: the next complete load is of
 * another build than the HTML that arrived, or the HTML was of the build that the last complete load
 * had and the Web app stopped answering right after, which is that build going down. Otherwise a
 * complete load of the same build means that a page of that build could not be opened while the Web
 * app was up, so it is reported as broken. An outage therefore never excuses the HTML of a build that
 * is coming up without its files, whether another outage follows it or not.
 * Failed loads that no complete load follows before the run ends are reported as unrecovered:
 * nothing shows that they were downtime of a release change.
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
  let interrupted = 0
  let outageStart: number | undefined
  let unrecovered: string | undefined
  let longestOutageMilliseconds = 0
  /** Reason of the first interrupted load of each build since the last complete load that is not excused. */
  const interruptions = new Map<string, string>()
  /** Build of the last complete load. */
  let servedBuild: string | undefined
  /** Whether the Web app stopped answering since the last complete load. */
  let wentDown = false
  do {
    const startedAt = performance.now()
    const result = await load()
    if (result.state === 'outage') {
      outages += 1
      // The build that was being served lost its files and then stopped answering: it was going down.
      if (!wentDown && servedBuild !== undefined) interruptions.delete(servedBuild)
      wentDown = true
    }
    if (result.state === 'interrupted') {
      interrupted += 1
      if (!interruptions.has(result.build)) interruptions.set(result.build, result.reason)
    }
    if (result.state === 'outage' || result.state === 'interrupted') {
      outageStart ??= startedAt
      unrecovered ??= result.reason
    }
    if (outageStart !== undefined) {
      longestOutageMilliseconds = Math.max(longestOutageMilliseconds, Math.round(performance.now() - outageStart))
    }
    if (result.state === 'broken') broken.add(result.reason)
    if (result.state === 'complete') {
      const interruption = interruptions.get(result.build)
      if (interruption !== undefined) {
        broken.add(`${interruption}, while the Web app kept serving the same build`)
      }
      complete += 1
      builds.add(result.build)
      servedBuild = result.build
      wentDown = false
      interruptions.clear()
      outageStart = undefined
      unrecovered = undefined
    }
    if (!isDone()) await Bun.sleep(ROUND_PAUSE_MILLISECONDS)
  } while (!isDone())
  return {
    complete, outages, interrupted, longestOutageMilliseconds, builds: builds.size, broken: [...broken],
    ...(unrecovered === undefined ? {} : { unrecovered }),
  }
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
  if (summary.unrecovered !== undefined) {
    return `The run ended before a page load completed again (${summary.unrecovered}), so the Web app was not seen to recover.`
  }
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
  const watchSeconds = seconds === undefined ? undefined : Number(seconds)
  if (
    !origin || !URL.canParse(origin) || !Number.isInteger(expectedBuilds) || expectedBuilds < 1 ||
    (watchSeconds !== undefined && !(Number.isFinite(watchSeconds) && watchSeconds > 0))
  ) {
    console.error('Usage: bun scripts/check-web-release-assets.ts <origin> <expected builds> [seconds]')
    process.exit(2)
  }
  let stopped = false
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { stopped = true })
  const end = watchSeconds === undefined ? Number.POSITIVE_INFINITY : performance.now() + watchSeconds * 1_000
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
