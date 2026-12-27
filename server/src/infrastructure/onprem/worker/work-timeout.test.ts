import { expect, test } from 'bun:test'
import { storeHandlerOutcome, WorkerTimeoutError } from './work-timeout'

test('stops the process after a handler ran too long, even when its outcome is never stored', async () => {
  const stops: string[] = []
  const hanging = storeHandlerOutcome(new WorkerTimeoutError(1), () => new Promise(() => undefined), () => stops.push('hanging'), 10)
  await expect(hanging).rejects.toBeInstanceOf(WorkerTimeoutError)
  const failing = storeHandlerOutcome(new WorkerTimeoutError(1), () => Promise.reject(new Error('database down')), () => stops.push('failing'))
  await expect(failing).rejects.toThrow('database down')
  await storeHandlerOutcome(new WorkerTimeoutError(1), async () => undefined, () => stops.push('stored'))
  expect(stops).toEqual(['hanging', 'failing', 'stored'])
})

test('keeps the process running after success and after other failures', async () => {
  let stored = 0
  let stopped = false
  for (const failure of [undefined, new Error('handler failed')]) {
    await storeHandlerOutcome(failure, async () => { stored += 1 }, () => { stopped = true })
  }
  expect(stored).toBe(2)
  expect(stopped).toBe(false)
})
