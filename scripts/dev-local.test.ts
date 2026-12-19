import { describe, expect, test } from 'bun:test'
import { parseDevArguments, seedDemoDataWhenReady, waitForServer, type DemoSeedOptions } from './dev-local'

/**
 * Builds a probe that returns the given answers in order and counts its calls.
 *
 * @param answers - Results of successive probes; later probes answer `false`.
 * @returns The probe and a reader for the number of calls so far.
 */
function scriptedProbe(...answers: boolean[]): { probe: () => Promise<boolean>; calls: () => number } {
  let index = 0
  return {
    probe: () => Promise.resolve(answers[index++] ?? false),
    calls: () => index,
  }
}

/**
 * Builds a fake clock whose `sleep` advances `now` without waiting.
 *
 * @returns The clock functions and the pauses requested so far.
 */
function fakeClock(): { now: () => number; sleep: (milliseconds: number) => Promise<void>; pauses: number[] } {
  let current = 1_000
  const pauses: number[] = []
  return {
    now: () => current,
    sleep: (milliseconds) => {
      pauses.push(milliseconds)
      current += milliseconds
      return Promise.resolve()
    },
    pauses,
  }
}

/**
 * Builds seed options whose wait is ready and whose seed succeeds, and records what happened.
 *
 * @param overrides - Replacements for individual options.
 * @returns The options, the reported messages, and a reader for how often the seed started.
 */
function seedOptions(overrides: Partial<DemoSeedOptions> = {}): {
  options: DemoSeedOptions
  reports: string[]
  starts: () => number
} {
  const reports: string[] = []
  let starts = 0
  return {
    options: {
      origin: 'http://localhost:3000',
      isStopping: () => false,
      waitUntilReady: () => Promise.resolve('ready'),
      startSeed: () => {
        starts += 1
        return Promise.resolve(0)
      },
      report: (message) => {
        reports.push(message)
      },
      ...overrides,
    },
    reports,
    starts: () => starts,
  }
}

describe('parseDevArguments', () => {
  test('starts without demo data when no argument is given', () => {
    expect(parseDevArguments([])).toEqual({ kind: 'run', seedDemoData: false })
  })

  test('asks for demo data with --demo', () => {
    expect(parseDevArguments(['--demo'])).toEqual({ kind: 'run', seedDemoData: true })
  })

  test('prints help even when other arguments are present', () => {
    expect(parseDevArguments(['--help'])).toEqual({ kind: 'help' })
    expect(parseDevArguments(['--demo', '-h'])).toEqual({ kind: 'help' })
    expect(parseDevArguments(['--unknown', '--help'])).toEqual({ kind: 'help' })
  })

  test('rejects the first unsupported argument', () => {
    expect(parseDevArguments(['--demo', '--seed', '--other'])).toEqual({ kind: 'invalid', argument: '--seed' })
    expect(parseDevArguments(['demo'])).toEqual({ kind: 'invalid', argument: 'demo' })
  })
})

describe('waitForServer', () => {
  test('is ready as soon as the probe answers', async () => {
    const { probe, calls } = scriptedProbe(true)
    const clock = fakeClock()
    const outcome = await waitForServer({ probe, isStopping: () => false, now: clock.now, sleep: clock.sleep })
    expect(outcome).toBe('ready')
    expect(calls()).toBe(1)
    expect(clock.pauses).toEqual([])
  })

  test('keeps probing at the interval until the server answers', async () => {
    const { probe, calls } = scriptedProbe(false, false, true)
    const clock = fakeClock()
    const outcome = await waitForServer({
      probe,
      isStopping: () => false,
      intervalMilliseconds: 250,
      timeoutMilliseconds: 10_000,
      now: clock.now,
      sleep: clock.sleep,
    })
    expect(outcome).toBe('ready')
    expect(calls()).toBe(3)
    expect(clock.pauses).toEqual([250, 250])
  })

  test('times out when the server never answers', async () => {
    const { probe, calls } = scriptedProbe()
    const clock = fakeClock()
    const outcome = await waitForServer({
      probe,
      isStopping: () => false,
      intervalMilliseconds: 500,
      timeoutMilliseconds: 1_000,
      now: clock.now,
      sleep: clock.sleep,
    })
    expect(outcome).toBe('timeout')
    // Probes at 0, 500 and 1000 ms; the last one is at the deadline.
    expect(calls()).toBe(3)
  })

  test('does not probe once shutdown has started', async () => {
    const { probe, calls } = scriptedProbe(true)
    const clock = fakeClock()
    const outcome = await waitForServer({ probe, isStopping: () => true, now: clock.now, sleep: clock.sleep })
    expect(outcome).toBe('stopped')
    expect(calls()).toBe(0)
  })

  test('reports a stop that began while the probe was in flight, even if the probe answered', async () => {
    let stopping = false
    const clock = fakeClock()
    const outcome = await waitForServer({
      probe: () => {
        stopping = true
        return Promise.resolve(true)
      },
      isStopping: () => stopping,
      now: clock.now,
      sleep: clock.sleep,
    })
    expect(outcome).toBe('stopped')
  })

  test('stops between probes when shutdown starts during the pause', async () => {
    let stopping = false
    const { probe, calls } = scriptedProbe(false, true)
    const clock = fakeClock()
    const outcome = await waitForServer({
      probe,
      isStopping: () => stopping,
      now: clock.now,
      sleep: (milliseconds) => {
        stopping = true
        return clock.sleep(milliseconds)
      },
    })
    expect(outcome).toBe('stopped')
    expect(calls()).toBe(1)
  })
})

describe('seedDemoDataWhenReady', () => {
  test('runs the seed once the server is ready and reports nothing on success', async () => {
    const { options, reports, starts } = seedOptions()
    expect(await seedDemoDataWhenReady(options)).toBe('seeded')
    expect(starts()).toBe(1)
    expect(reports).toEqual([])
  })

  test('does not start the seed when the server never answered, and says how to seed later', async () => {
    const { options, reports, starts } = seedOptions({ waitUntilReady: () => Promise.resolve('timeout') })
    expect(await seedDemoDataWhenReady(options)).toBe('timeout')
    expect(starts()).toBe(0)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('http://localhost:3000')
    expect(reports[0]).toContain('bun run demo-data:seed')
  })

  test('does not start the seed when shutdown began during the wait', async () => {
    const { options, reports, starts } = seedOptions({ waitUntilReady: () => Promise.resolve('stopped') })
    expect(await seedDemoDataWhenReady(options)).toBe('stopped')
    expect(starts()).toBe(0)
    expect(reports).toEqual([])
  })

  test('does not start the seed when shutdown began right after the wait reported ready', async () => {
    const { options, reports, starts } = seedOptions({ isStopping: () => true })
    expect(await seedDemoDataWhenReady(options)).toBe('stopped')
    expect(starts()).toBe(0)
    expect(reports).toEqual([])
  })

  test('reports a failed seed without throwing, so the other processes keep running', async () => {
    const { options, reports } = seedOptions({ startSeed: () => Promise.resolve(1) })
    expect(await seedDemoDataWhenReady(options)).toBe('failed')
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('exited with code 1')
    expect(reports[0]).toContain('keep running')
  })

  test('stays quiet when the seed was interrupted by shutdown', async () => {
    let stopping = false
    const { options, reports } = seedOptions({
      isStopping: () => stopping,
      startSeed: () => {
        stopping = true
        return Promise.resolve(1)
      },
    })
    expect(await seedDemoDataWhenReady(options)).toBe('stopped')
    expect(reports).toEqual([])
  })
})
