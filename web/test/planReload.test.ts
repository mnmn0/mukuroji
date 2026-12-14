import { describe, expect, test } from 'bun:test'
import { createPlanReload } from '../src/features/plan/model/planReload'

describe('plan reload', () => {
  test('joins a read already running, and starts a new one once it is done', async () => {
    const finishes: (() => void)[] = []
    let started = 0
    const reload = createPlanReload(() => {
      started += 1
      return new Promise<void>((resolve) => finishes.push(resolve))
    })

    const first = reload()
    const second = reload()
    expect(second).toBe(first)
    expect(started).toBe(1)

    let firstDone = false
    void first.then(() => {
      firstDone = true
    })
    await Promise.resolve()
    expect(firstDone).toBe(false)
    finishes[0]?.()
    await first
    expect(firstDone).toBe(true)

    const third = reload()
    expect(third).not.toBe(first)
    expect(started).toBe(2)
    finishes[1]?.()
    await third
  })

  test('lets the next read start after a failed one', async () => {
    let calls = 0
    const reload = createPlanReload(async () => {
      calls += 1
      if (calls === 1) throw new Error('offline')
    })
    await expect(reload()).rejects.toThrow('offline')
    await reload()
    expect(calls).toBe(2)
  })
})
