import type { CreateProjectFromPrecedentResponse } from '@mukuroji/contracts'
import { describe, expect, test } from 'bun:test'
import { runPrecedentCopy } from '../src/features/precedents/mutations/runPrecedentCopy'

const created: CreateProjectFromPrecedentResponse = {
  teamId: 'core-team',
  projectId: 'copy',
  name: 'Billing again',
  href: '/projects/copy/overview?teamId=core-team',
  workItemCount: 2,
}

describe('runPrecedentCopy', () => {
  test('does not open the new Project when its screen was left while the directory reloaded', async () => {
    let releaseReload = () => {}
    let current = true
    const opened: CreateProjectFromPrecedentResponse[] = []
    const run = runPrecedentCopy({
      send: async () => created,
      onProjectCreated: () => new Promise<void>((resolve) => {
        releaseReload = resolve
      }),
      onOpen: (project) => {
        opened.push(project)
      },
      isCurrent: () => current,
    })
    // The reload is still running when the member moves to another past Project.
    await Promise.resolve()
    current = false
    releaseReload()
    expect(await run).toEqual({ kind: 'left' })
    expect(opened).toEqual([])
  })

  test('opens the new Project once the directory reloaded', async () => {
    const opened: CreateProjectFromPrecedentResponse[] = []
    const outcome = await runPrecedentCopy({
      send: async () => created,
      onProjectCreated: async () => {},
      onOpen: (project) => {
        opened.push(project)
      },
      isCurrent: () => true,
    })
    expect(outcome).toEqual({ kind: 'opened' })
    expect(opened).toEqual([created])
  })

  test('reports a failed reload without opening anything', async () => {
    const failure = new Error('reload failed')
    let openCount = 0
    const outcome = await runPrecedentCopy({
      send: async () => created,
      onProjectCreated: async () => {
        throw failure
      },
      onOpen: () => {
        openCount += 1
      },
      isCurrent: () => true,
    })
    expect(outcome).toEqual({ kind: 'failed', error: failure })
    expect(openCount).toBe(0)
  })
})
