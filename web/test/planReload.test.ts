import { describe, expect, test } from 'bun:test'
import { createPlanReload } from '../src/features/plan/model/planReload'

/**
 * Lets pending promise callbacks run.
 *
 * @returns A promise that settles after queued microtasks.
 */
async function flush(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await Promise.resolve()
}

describe('plan reload', () => {
  test('answers a call made during a read with a read started after that read', async () => {
    const finishes: (() => void)[] = []
    let started = 0
    const reload = createPlanReload(() => {
      started += 1
      return new Promise<void>((resolve) => finishes.push(resolve))
    })

    const first = reload()
    const second = reload()
    const third = reload()
    // Calls during a read share one follow-up read; nothing overlaps.
    expect(second).toBe(third)
    expect(started).toBe(1)

    let secondDone = false
    void second.then(() => {
      secondDone = true
    })
    finishes[0]?.()
    await first
    await flush()
    // The follow-up read starts only after the first one, and the waiting callers settle with it.
    expect(started).toBe(2)
    expect(secondDone).toBe(false)
    finishes[1]?.()
    await second
    expect(secondDone).toBe(true)

    const fourth = reload()
    expect(started).toBe(3)
    finishes[2]?.()
    await fourth
  })

  test('still reads again after a failed read', async () => {
    let calls = 0
    let failFirst: (error: Error) => void = () => undefined
    const reload = createPlanReload(() => {
      calls += 1
      if (calls === 1) return new Promise<void>((_, reject) => { failFirst = reject })
      return Promise.resolve()
    })
    const first = reload()
    const second = reload()
    failFirst(new Error('offline'))
    await expect(first).rejects.toThrow('offline')
    await second
    expect(calls).toBe(2)
  })
})
