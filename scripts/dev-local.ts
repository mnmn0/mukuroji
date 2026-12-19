import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setupLocalEnvironment } from './local-env'
import { readLocalApiOrigin } from './seed-demo-data'

/**
 * One long-running development process started by `bun run dev`.
 */
interface DevProcessDefinition {
  /** Label printed before each output line. */
  readonly label: string
  /** Root `package.json` script that starts the process. */
  readonly script: string
  /** ANSI color code for the label. */
  readonly color: number
}

/**
 * A started development process and how it ended.
 */
interface RunningDevProcess {
  /** The definition the process was started from. */
  readonly definition: DevProcessDefinition
  /** The child process, which leads its own process group. */
  readonly child: ChildProcess
  /** Resolves with the exit code (or 1 for a signal) once the process has exited. */
  readonly exited: Promise<number>
}

const devProcesses: readonly DevProcessDefinition[] = [
  { label: 'server', script: 'server:dev', color: 36 },
  { label: 'workers', script: 'workers:dev', color: 35 },
  { label: 'web', script: 'web:dev', color: 32 },
]

/** One-shot process that `bun run dev --demo` runs after the server answers. */
const demoSeedProcess: DevProcessDefinition = { label: 'demo', script: 'demo-data:seed', color: 33 }

/** Time to let processes finish their current batch after SIGTERM before they are killed. */
const shutdownGraceMilliseconds = 20_000

/** Longest time `--demo` waits for the server's health check before giving up on seeding. */
const serverWaitTimeoutMilliseconds = 60_000

/** Pause between two health checks while `--demo` waits for the server. */
const serverWaitIntervalMilliseconds = 500

/** Longest time one health check may take before it counts as unanswered. */
const serverProbeTimeoutMilliseconds = 2_000

const repositoryRoot = resolve(import.meta.dir, '..')

/** Usage text printed for `--help` and argument errors. */
const usage = `Usage: bun run dev [--demo]

Options:
  --demo      Add demo data with \`bun run demo-data:seed\` once the server answers.
              Reruns only create what is missing.
  -h, --help  Print this text.

Environment:
  MUKUROJI_DEMO_API_URL  local server URL that --demo waits for and seeds (default http://localhost:3000)`

/**
 * What the `bun run dev` command line asks for.
 */
export type DevArguments =
  | {
      /** Start the development processes. */
      readonly kind: 'run'
      /** Whether to add demo data once the server answers. */
      readonly seedDemoData: boolean
    }
  | {
      /** Print the usage text and exit. */
      readonly kind: 'help'
    }
  | {
      /** Reject the command line. */
      readonly kind: 'invalid'
      /** The first argument that is not supported. */
      readonly argument: string
    }

/**
 * How waiting for the server ended.
 *
 * `ready` means the health check answered, `stopped` that shutdown started first, and `timeout` that
 * the server never answered in time.
 */
export type ServerWaitOutcome = 'ready' | 'stopped' | 'timeout'

/**
 * Inputs of {@link waitForServer}; the clock and the pause are replaceable in tests.
 */
export interface ServerWaitOptions {
  /** Returns whether the server answered its health check. */
  readonly probe: () => Promise<boolean>
  /** Returns whether shutdown has started, which ends the wait. */
  readonly isStopping: () => boolean
  /** Longest time to wait in milliseconds. */
  readonly timeoutMilliseconds?: number
  /** Pause between two probes in milliseconds. */
  readonly intervalMilliseconds?: number
  /** Pauses for the given number of milliseconds. */
  readonly sleep?: (milliseconds: number) => Promise<void>
  /** Returns the current time in epoch milliseconds. */
  readonly now?: () => number
}

/**
 * How one `--demo` seeding attempt ended.
 *
 * `seeded` means the seed script succeeded and `failed` that it exited with an error. `timeout` means
 * it never started because the server did not answer in time, and `stopped` that shutdown began before
 * it started or while it ran.
 */
export type DemoSeedOutcome = 'seeded' | 'failed' | 'stopped' | 'timeout'

/**
 * Inputs of {@link seedDemoDataWhenReady}; every side effect is injected so tests can replace it.
 */
export interface DemoSeedOptions {
  /** The local server origin the seed waits for, used in messages. */
  readonly origin: string
  /** Returns whether shutdown has started. */
  readonly isStopping: () => boolean
  /** Waits for the server and reports how the wait ended. */
  readonly waitUntilReady: () => Promise<ServerWaitOutcome>
  /** Starts the seed script and resolves with its exit code. */
  readonly startSeed: () => Promise<number>
  /** Prints a message about a seed that did not run or did not succeed. */
  readonly report: (message: string) => void
}

/**
 * Reads the arguments that follow `bun run dev`.
 *
 * @param args - The command line arguments after the script name.
 * @returns The requested action, or the first unsupported argument.
 */
export function parseDevArguments(args: readonly string[]): DevArguments {
  if (args.includes('--help') || args.includes('-h')) return { kind: 'help' }
  const unsupported = args.find((argument) => argument !== '--demo')
  if (unsupported !== undefined) return { kind: 'invalid', argument: unsupported }
  return { kind: 'run', seedDemoData: args.includes('--demo') }
}

/**
 * Probes the server until it answers, shutdown starts, or the timeout passes.
 *
 * @param options - The probe, the shutdown check, and optional timing overrides.
 * @returns How the wait ended.
 */
export async function waitForServer(options: ServerWaitOptions): Promise<ServerWaitOutcome> {
  const now = options.now ?? Date.now
  const sleep =
    options.sleep ??
    ((milliseconds: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, milliseconds)))
  const deadline = now() + (options.timeoutMilliseconds ?? serverWaitTimeoutMilliseconds)
  for (;;) {
    if (options.isStopping()) return 'stopped'
    const answered = await options.probe()
    // Shutdown may have started while the probe was in flight.
    if (options.isStopping()) return 'stopped'
    if (answered) return 'ready'
    if (now() >= deadline) return 'timeout'
    await sleep(options.intervalMilliseconds ?? serverWaitIntervalMilliseconds)
  }
}

/**
 * Asks the local server's health endpoint whether it is up.
 *
 * @param origin - The local server origin without a trailing slash.
 * @returns Whether the server answered with a success status.
 */
async function probeServerHealth(origin: string): Promise<boolean> {
  try {
    const response = await fetch(`${origin}/api/health`, {
      signal: AbortSignal.timeout(serverProbeTimeoutMilliseconds),
    })
    await response.body?.cancel()
    return response.ok
  } catch {
    // The server is not listening yet, or did not answer in time.
    return false
  }
}

/**
 * Formats the colored label that prefixes a process's output lines.
 *
 * @param definition - The process the line came from.
 * @returns The label padded to the longest label.
 */
function formatLabel(definition: DevProcessDefinition): string {
  const width = Math.max(...[...devProcesses, demoSeedProcess].map((entry) => entry.label.length))
  const label = definition.label.padEnd(width)
  return process.stdout.isTTY ? `\u001b[${definition.color}m[${label}]\u001b[0m` : `[${label}]`
}

/**
 * Sends a signal to a child's whole process group so `bun run` wrappers and their children stop together.
 *
 * @param child - The process group leader.
 * @param signal - The signal to send.
 */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals | 0): boolean {
  if (child.pid === undefined) return false
  try {
    process.kill(-child.pid, signal)
    return true
  } catch {
    // The whole group has already exited.
    return false
  }
}

/**
 * Waits until no process remains in any of the groups, killing them once the deadline passes.
 *
 * The `bun run` wrapper can exit before its children, such as a worker finishing its current batch,
 * so waiting for the group leaders alone would leave those children running.
 *
 * @param running - The started processes whose groups to wait for.
 * @param deadline - Returns the time in epoch milliseconds after which remaining groups are killed.
 */
async function waitForGroups(running: readonly RunningDevProcess[], deadline: () => number): Promise<void> {
  while (running.some((entry) => signalGroup(entry.child, 0))) {
    if (Date.now() >= deadline()) {
      for (const entry of running) signalGroup(entry.child, 'SIGKILL')
      return
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 200))
  }
}

/**
 * Starts one development process in its own process group and prefixes its output.
 *
 * @param definition - The process to start.
 * @returns The running process.
 */
function startDevProcess(definition: DevProcessDefinition): RunningDevProcess {
  const child = spawn(process.execPath, ['run', definition.script], {
    cwd: repositoryRoot,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const label = formatLabel(definition)
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue
    createInterface({ input: stream }).on('line', (line) => {
      process.stdout.write(`${label} ${line}\n`)
    })
  }
  const exited = new Promise<number>((resolveExit) => {
    child.on('error', (error) => {
      process.stderr.write(`${label} failed to start: ${error.message}\n`)
      resolveExit(1)
    })
    child.on('exit', (code) => resolveExit(code ?? 1))
  })
  return { definition, child, exited }
}

/**
 * Starts Floci and waits for its ready hooks, using the same script as `bun run floci:up`.
 *
 * @returns Whether Floci became ready.
 */
function startFloci(): boolean {
  const result = spawnSync('sh', ['floci/up.sh'], { cwd: repositoryRoot, stdio: 'inherit' })
  if (result.error) console.error(`Could not run floci/up.sh: ${result.error.message}`)
  return result.status === 0
}

/**
 * Adds demo data through the running server once it answers its health check.
 *
 * A failed or skipped seed never stops the development processes: the data is optional, and
 * `bun run demo-data:seed` can be rerun by hand.
 *
 * @param options - The server to wait for and the injected wait, start and report functions.
 * @returns How the attempt ended.
 */
export async function seedDemoDataWhenReady(options: DemoSeedOptions): Promise<DemoSeedOutcome> {
  const outcome = await options.waitUntilReady()
  // The seed must not start once shutdown has begun, whatever the wait reported.
  if (outcome === 'stopped' || options.isStopping()) return 'stopped'
  if (outcome === 'timeout') {
    options.report(
      `The server at ${options.origin} did not answer within ${serverWaitTimeoutMilliseconds / 1000} seconds; ` +
        'run `bun run demo-data:seed` once it is up.',
    )
    return 'timeout'
  }
  const code = await options.startSeed()
  if (code === 0) return 'seeded'
  // A seed interrupted by shutdown is not a failure worth reporting.
  if (options.isStopping()) return 'stopped'
  options.report(
    `exited with code ${code}; the server, workers and Web keep running. ` +
      'Fix the cause and run `bun run demo-data:seed`.',
  )
  return 'failed'
}

/**
 * Prepares `.env`, starts Floci, then runs the server, workers and Web until one exits or the user stops them.
 *
 * With `--demo`, also adds demo data once the server answers.
 *
 * @param args - The command line arguments after the script name.
 * @returns The exit code: the first process's non-zero code, 2 for a usage error, or 0 after a normal stop.
 */
async function main(args: readonly string[]): Promise<number> {
  const parsed = parseDevArguments(args)
  if (parsed.kind === 'help') {
    console.log(usage)
    return 0
  }
  if (parsed.kind === 'invalid') {
    console.error(`Unknown argument: ${parsed.argument}`)
    console.error(usage)
    return 2
  }
  let demoOrigin: string | undefined
  if (parsed.seedDemoData) {
    try {
      // Reject a server URL the seed script would refuse before anything starts.
      demoOrigin = readLocalApiOrigin(process.env.MUKUROJI_DEMO_API_URL || undefined)
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      console.error(usage)
      return 2
    }
  }

  const { generated, secrets } = setupLocalEnvironment(repositoryRoot)
  if (generated.length > 0) console.log(`.env: generated ${generated.join(', ')}.`)
  // Bun loaded `.env` into this process before setup ran, so an empty secret it inherited would
  // override the generated value in Docker Compose and the child processes. Pass the file values instead.
  for (const [name, value] of Object.entries(secrets)) {
    if (!process.env[name]) process.env[name] = value
  }
  if (!startFloci()) return 1

  const running = devProcesses.map(startDevProcess)
  // The demo seed is tracked apart from `running`: it ends on its own, and its exit must not stop the others.
  const oneShot: RunningDevProcess[] = []
  console.log('Started server, workers and Web: http://localhost:5173 . Press Ctrl+C to stop them.')
  console.log('Floci keeps running so the next start is fast; stop it with `bun run dev:down`.')

  let stopping = false
  let exitCode = 0
  let deadline = Number.POSITIVE_INFINITY
  let requestStop = (): void => {}
  const stopRequested = new Promise<void>((resolveStop) => {
    requestStop = resolveStop
  })
  /**
   * Asks every process group to stop; groups that outlive the grace period are killed.
   * A second request, such as pressing Ctrl+C again, kills the remaining groups at once.
   */
  const stopAll = (): void => {
    if (stopping) {
      deadline = 0
      for (const entry of [...running, ...oneShot]) signalGroup(entry.child, 'SIGKILL')
      return
    }
    stopping = true
    deadline = Date.now() + shutdownGraceMilliseconds
    requestStop()
    for (const entry of [...running, ...oneShot]) signalGroup(entry.child, 'SIGTERM')
  }
  process.on('SIGINT', stopAll)
  process.on('SIGTERM', stopAll)

  for (const entry of running) {
    void entry.exited.then((code) => {
      if (stopping) return
      console.error(`${formatLabel(entry.definition)} exited with code ${code}; stopping the others.`)
      exitCode = code === 0 ? 1 : code
      stopAll()
    })
  }

  if (demoOrigin !== undefined) {
    const origin = demoOrigin
    const label = formatLabel(demoSeedProcess)
    console.log(`${label} Waiting for ${origin} before adding demo data.`)
    void seedDemoDataWhenReady({
      origin,
      isStopping: () => stopping,
      waitUntilReady: () => waitForServer({ probe: () => probeServerHealth(origin), isStopping: () => stopping }),
      startSeed: () => {
        const seed = startDevProcess(demoSeedProcess)
        oneShot.push(seed)
        return seed.exited.then((code) => {
          // Forget a finished seed, so a shutdown long after it never signals a process group id that the
          // system has since given to another process. During shutdown it stays listed until its group is gone.
          if (!stopping) oneShot.splice(oneShot.indexOf(seed), 1)
          return code
        })
      },
      report: (message) => console.error(`${label} ${message}`),
    }).catch((error: unknown) => {
      // Seeding is optional, so an unexpected failure is reported without stopping the others.
      console.error(`${label} ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  // Enforce the deadline from the moment shutdown starts, even if a group leader never exits on SIGTERM.
  await stopRequested
  // No seed can start after shutdown began, so the list is complete here.
  const started = [...running, ...oneShot]
  await waitForGroups(started, () => deadline)
  await Promise.all(started.map((entry) => entry.exited))
  return exitCode
}

if (import.meta.main) {
  try {
    process.exit(await main(process.argv.slice(2)))
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}
