import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY,
  PROJECT_PRECEDENT_SCHEMA_VERSION,
  type AutomationProjectTemplateWorkItem,
  type ProjectPrecedentResponse,
  type ProjectPrecedentStep,
  type WorkItemScheduleCalendarPolicy,
} from '@mukuroji/contracts'
import {
  copyProjectPrecedent,
  createPrecedentCopyId,
  layOutPrecedentSteps,
  mergePrecedentCopyCharter,
  PRECEDENT_COPY_MAX_WORK_ITEMS,
  PrecedentCopyError,
  type PrecedentCopyCharter,
  type PrecedentCopyInput,
  type PrecedentCopyPorts,
} from './copy-project-precedent'

/**
 * Builds a step with defaults.
 *
 * @param workItemId - Work Item that heads the step.
 * @param overrides - Fields to change.
 * @returns The step.
 */
function step(workItemId: string, overrides: Partial<ProjectPrecedentStep> = {}): ProjectPrecedentStep {
  return {
    workItemId,
    wbsNumber: workItemId,
    title: `Step ${workItemId}`,
    href: `/projects/billing/plan?issueId=${workItemId}`,
    done: [{ workItemId, title: `Step ${workItemId}`, href: '', statusCategory: 'completed' }],
    stumbles: [],
    decisions: [],
    deliverables: [],
    updates: [],
    ...overrides,
  }
}

/** A past Project with two steps. */
const procedure: ProjectPrecedentResponse = {
  schemaVersion: PROJECT_PRECEDENT_SCHEMA_VERSION,
  teamId: 'core',
  projectId: 'billing',
  name: 'Billing',
  tags: ['billing'],
  purpose: 'Move billing',
  closed: true,
  retrospective: 'confirmed',
  lessons: [],
  steps: [
    step('plan', { actualStartDate: '2026-05-04', actualEndDate: '2026-05-06' }),
    step('build'),
  ],
  unplaced: { stumbles: [], decisions: [], updates: [], deliverables: [] },
  members: [],
}

/** Request scope used by every test. */
const input: PrecedentCopyInput = {
  workspaceId: 'ws',
  teamId: 'core',
  projectId: 'billing',
  callerKey: 'admin@example.com',
  idempotencyKey: 'key-1',
  request: { name: 'Billing again', startDate: '2027-01-04', stepWorkItemIds: ['plan'] },
}

/**
 * Builds in-memory ports that record what the copy wrote.
 *
 * @param existingIds - Project IDs that already exist.
 * @param archivedIds - Existing Project IDs that were archived.
 * @returns The ports and the recorded writes.
 */
function fakePorts(existingIds: string[] = [], archivedIds: string[] = []) {
  const created: string[] = []
  const charters: PrecedentCopyCharter[] = []
  const placements: number[] = []
  const ports: PrecedentCopyPorts<AutomationProjectTemplateWorkItem> = {
    readPrecedentProject: async () => ({ closed: true }),
    readProcedure: async () => procedure,
    readWorkItemsCompleteness: async () => 'complete',
    readCalendarPolicy: async () => DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY,
    readSourceCalendarPolicies: async () => ({ byWorkItemId: new Map(), project: DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY }),
    planWorkItems: (template) => ({ workItems: template, endDate: '2027-01-06' }),
    preflightWorkItems: async () => {},
    listProjectsWithIdPrefix: async (prefix) => [...existingIds, ...created]
      .filter((id) => id.startsWith(prefix))
      .map((id) => ({ id, name: id, ...(archivedIds.includes(id) ? { archived: true } : {}) })),
    createProposedProject: async (id, name) => {
      if (!created.includes(id)) created.push(id)
      return { id, name }
    },
    readCharter: async () => ({ revision: charters.length, ...(charters.length > 0 ? { precedentProjectId: 'billing' } : {}) }),
    saveCharter: async (_projectId, _revision, charter) => {
      charters.push(charter)
    },
    createWorkItems: async (_projectId, workItems) => {
      placements.push(workItems.length)
      return workItems.length
    },
    afterCopy: async () => {},
  }
  return { ports, created, charters, placements }
}

describe('copyProjectPrecedent', () => {
  test('creates the proposed Project once and returns the finished copy for the same key and input', async () => {
    const { ports, created, charters, placements } = fakePorts()
    const first = await copyProjectPrecedent(ports, input)
    const again = await copyProjectPrecedent(ports, input)
    expect(again.project.id).toBe(first.project.id)
    expect(again.workItemCount).toBe(first.workItemCount)
    expect(created).toEqual([first.project.id])
    // A finished copy does not place its Work Items again, so later edits stay.
    expect(placements).toEqual([1])
    expect(charters).toEqual([{
      purpose: 'Move billing',
      plannedStartDate: '2027-01-04',
      plannedEndDate: '2027-01-06',
      tags: ['billing'],
    }])
    expect(first.workItemCount).toBe(1)
  })

  test('resumes the Work Items of a copy that stopped before its charter was written', async () => {
    const { ports, charters, placements } = fakePorts()
    const saveCharter = ports.saveCharter
    let failCharter = true
    ports.saveCharter = async (...args) => {
      if (failCharter) {
        failCharter = false
        throw new Error('Charter write failed.')
      }
      await saveCharter(...args)
    }
    await expect(copyProjectPrecedent(ports, input)).rejects.toThrow('Charter write failed.')
    expect(charters).toEqual([])
    await copyProjectPrecedent(ports, input)
    expect(placements).toEqual([1, 1])
    expect(charters).toHaveLength(1)
  })

  test('answers a concurrent attempt with the same key with the copy that finished first', async () => {
    const { ports, charters, placements } = fakePorts()
    // Both attempts are past the charter check before either places its Work Items.
    const entered: Array<() => void> = []
    const bothEntered = new Promise<void>((resolve) => {
      ports.createWorkItems = async (_projectId, workItems) => {
        await new Promise<void>((resume) => {
          entered.push(resume)
          if (entered.length === 2) resolve()
        })
        // Like the charter fence on every placement: nothing commits once the copy finished.
        if (charters.length > 0) throw new Error('Placement condition failed.')
        placements.push(workItems.length)
        return workItems.length
      }
    })
    const first = copyProjectPrecedent(ports, input)
    const second = copyProjectPrecedent(ports, input)
    await bothEntered
    entered[0]?.()
    const firstResult = await first
    entered[1]?.()
    const secondResult = await second
    expect(secondResult).toEqual(firstResult)
    expect(placements).toEqual([1])
    expect(charters).toHaveLength(1)
  })

  test('does not write the charter again when a concurrent attempt finished during the placement', async () => {
    const { ports, charters } = fakePorts()
    const createWorkItems = ports.createWorkItems
    ports.createWorkItems = async (projectId, workItems) => {
      const count = await createWorkItems(projectId, workItems)
      // Another attempt with the key finishes, and a member edits the charter after it.
      charters.push({ description: 'Edited by a member', plannedStartDate: '2027-01-04', tags: [] })
      return count
    }
    const result = await copyProjectPrecedent(ports, input)
    expect(result.workItemCount).toBe(1)
    expect(charters).toEqual([{ description: 'Edited by a member', plannedStartDate: '2027-01-04', tags: [] }])
  })

  test('answers with the finished copy when its charter save lost to a concurrent finish', async () => {
    const { ports, charters } = fakePorts()
    ports.saveCharter = async () => {
      charters.push({ plannedStartDate: '2027-01-04', tags: [] })
      throw new Error('Charter revision changed.')
    }
    const result = await copyProjectPrecedent(ports, input)
    expect(result.workItemCount).toBe(1)
  })

  test('resumes a copy whose own Work Items took the Team past the usual WBS limit, but starts no new one there', async () => {
    const { ports, created, charters } = fakePorts()
    const saveCharter = ports.saveCharter
    ports.saveCharter = async () => {
      throw new Error('Charter write failed.')
    }
    await expect(copyProjectPrecedent(ports, input)).rejects.toThrow('Charter write failed.')
    // The copy's Work Items now make the Team larger than the usual limit.
    ports.readWorkItemsCompleteness = async () => 'beyondNewCopyLimit'
    ports.saveCharter = saveCharter
    const resumed = await copyProjectPrecedent(ports, input)
    expect(resumed.project.id).toBe(created[0] ?? '')
    expect(charters).toHaveLength(1)
    const fresh = fakePorts()
    fresh.ports.readWorkItemsCompleteness = async () => 'beyondNewCopyLimit'
    const error = await copyProjectPrecedent(fresh.ports, input).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'PrecedentProcedureIncomplete' })
    expect(fresh.created).toEqual([])
  })

  test('refuses a past Project whose Work Items or hierarchy could not be read whole', async () => {
    const { ports, created, placements } = fakePorts()
    ports.readWorkItemsCompleteness = async () => 'incomplete'
    const error = await copyProjectPrecedent(ports, input).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'PrecedentProcedureIncomplete' })
    expect(created).toEqual([])
    expect(placements).toEqual([])
  })

  test('returns a finished copy for its key and request even when the past Project can no longer be read whole', async () => {
    const { ports, created, placements } = fakePorts()
    const first = await copyProjectPrecedent(ports, input)
    ports.readWorkItemsCompleteness = async () => 'incomplete'
    const again = await copyProjectPrecedent(ports, input)
    expect(again.project.id).toBe(first.project.id)
    expect(again.workItemCount).toBe(first.workItemCount)
    expect(created).toEqual([first.project.id])
    expect(placements).toEqual([1])
    // Other input with the key is not that copy, so the incomplete read refuses it.
    const other = await copyProjectPrecedent(ports, { ...input, request: { ...input.request, name: 'Other' } })
      .catch((caught: unknown) => caught)
    expect(other).toMatchObject({ code: 'PrecedentProcedureIncomplete' })
  })

  test('refuses a past Project that is not closed before writing anything', async () => {
    const { ports, created } = fakePorts()
    ports.readPrecedentProject = async () => ({ closed: false })
    ports.readProcedure = async () => {
      throw new Error('The procedure of a Project that is not closed is not read.')
    }
    const error = await copyProjectPrecedent(ports, input).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'InvalidPrecedentCopy', message: 'Only a closed Project can be copied.' })
    expect(created).toEqual([])
  })

  test('refuses a past Project reopened before its procedure was read', async () => {
    const { ports, created } = fakePorts()
    ports.readProcedure = async () => ({ ...procedure, closed: false })
    await expect(copyProjectPrecedent(ports, input)).rejects.toMatchObject({ code: 'InvalidPrecedentCopy' })
    expect(created).toEqual([])
  })

  test('returns a finished copy without reading the past procedure again', async () => {
    const { ports, created, placements } = fakePorts()
    const first = await copyProjectPrecedent(ports, input)
    ports.readProcedure = async () => {
      throw new Error('A link read failed.')
    }
    const again = await copyProjectPrecedent(ports, input)
    expect(again.project.id).toBe(first.project.id)
    expect(again.workItemCount).toBe(first.workItemCount)
    expect(created).toEqual([first.project.id])
    expect(placements).toEqual([1])
    // The past Project is still authorized and has to stay closed.
    ports.readPrecedentProject = async () => ({ closed: false })
    await expect(copyProjectPrecedent(ports, input)).rejects.toMatchObject({ code: 'InvalidPrecedentCopy' })
  })

  test('refuses too many Work Items before laying the steps out', async () => {
    const { ports, created } = fakePorts()
    // One step ran for over a century, longer than any date range the layout counts days over.
    const steps = Array.from({ length: PRECEDENT_COPY_MAX_WORK_ITEMS + 1 }, (_, index) => step(`s${index}`, {
      actualStartDate: index === 0 ? '1900-01-01' : '2026-01-01',
      actualEndDate: index === 0 ? '2026-01-01' : '2026-12-31',
    }))
    ports.readProcedure = async () => ({ ...procedure, steps })
    ports.planWorkItems = () => {
      throw new RangeError('The layout ran past the date range.')
    }
    const many = { ...input, request: { ...input.request, stepWorkItemIds: steps.map((item) => item.workItemId) } }
    await expect(copyProjectPrecedent(ports, many)).rejects.toMatchObject({
      code: 'InvalidPrecedentCopy',
      message: `A copy can create at most ${PRECEDENT_COPY_MAX_WORK_ITEMS} Work Items. Choose fewer steps.`,
    })
    expect(created).toEqual([])
  })

  test('refuses the same key with other input before writing anything', async () => {
    const { ports: first, created: earlier } = fakePorts()
    await copyProjectPrecedent(first, input)
    const { ports, created } = fakePorts(earlier)
    const changed = { ...input, request: { ...input.request, startDate: '2027-02-01' } }
    const error = await copyProjectPrecedent(ports, changed).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(PrecedentCopyError)
    expect(error).toMatchObject({ code: 'PrecedentCopyConflict' })
    expect(created).toEqual([])
  })

  test('refuses to finish an earlier copy when the past Project or the calendar changed since', async () => {
    const { ports: first, created: earlier } = fakePorts()
    await copyProjectPrecedent(first, input)
    const { ports, created } = fakePorts(earlier)
    const retitled = {
      ...ports,
      readProcedure: async () => ({ ...procedure, steps: [step('plan', { title: 'Plan again' }), ...procedure.steps.slice(1)] }),
    }
    await expect(copyProjectPrecedent(retitled, input)).rejects.toMatchObject({ code: 'PrecedentCopyConflict' })
    const holiday = {
      ...ports,
      readCalendarPolicy: async () => ({ ...DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY, holidays: ['2027-01-05'] }),
    }
    await expect(copyProjectPrecedent(holiday, input)).rejects.toMatchObject({ code: 'PrecedentCopyConflict' })
    expect(created).toEqual([])
  })

  test('ends the copy ID with the number of Work Items the copy creates', () => {
    const template = layOutPrecedentSteps(procedure.steps, () => DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY)
    const { copyId } = createPrecedentCopyId(input, { template, calendarPolicy: DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY, tags: [] })
    expect(copyId.endsWith('002')).toBe(true)
  })

  test('derives the same ID for the same request and source', () => {
    const source = { template: [], calendarPolicy: DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY, tags: [] }
    expect(createPrecedentCopyId(input, source)).toEqual(createPrecedentCopyId(input, { ...source }))
  })

  test('refuses the same key once its copy was archived, whatever the input', async () => {
    const { ports: first, created: earlier } = fakePorts()
    await copyProjectPrecedent(first, input)
    const { ports, created } = fakePorts(earlier, earlier)
    const renamed = { ...input, request: { ...input.request, name: 'Billing once more' } }
    await expect(copyProjectPrecedent(ports, renamed)).rejects.toMatchObject({ code: 'PrecedentCopyConflict' })
    await expect(copyProjectPrecedent(ports, input)).rejects.toMatchObject({ code: 'PrecedentCopyConflict' })
    expect(created).toEqual([])
  })

  test('refuses a finished copy archived after the Projects were listed, as the charter read tells', async () => {
    const { ports, created, placements } = fakePorts()
    await copyProjectPrecedent(ports, input)
    // The list still shows the copy unarchived; the charter read made after it says archived.
    const readCharter = ports.readCharter
    ports.readCharter = async (projectId) => ({ ...await readCharter(projectId), archived: true })
    await expect(copyProjectPrecedent(ports, input)).rejects.toMatchObject({ code: 'PrecedentCopyConflict' })
    expect(created).toHaveLength(1)
    expect(placements).toEqual([1])
  })

  test('resumes a created copy without checking again that its Work Items can be created', async () => {
    const { ports: first, created: earlier } = fakePorts()
    const copied = await copyProjectPrecedent(first, input)
    const { ports } = fakePorts(earlier)
    const archivedType = {
      ...ports,
      preflightWorkItems: async () => {
        throw new Error('The Work Item Type was archived.')
      },
    }
    await expect(copyProjectPrecedent(archivedType, input)).resolves.toMatchObject({ project: { id: copied.project.id } })
    await expect(copyProjectPrecedent(archivedType, { ...input, idempotencyKey: 'key-2' })).rejects.toThrow('archived')
  })

  test('refuses a step the past Project does not have', async () => {
    const { ports } = fakePorts()
    const unknown = { ...input, request: { ...input.request, stepWorkItemIds: ['missing'] } }
    await expect(copyProjectPrecedent(ports, unknown)).rejects.toMatchObject({
      code: 'InvalidPrecedentCopy',
      message: 'Every chosen step must be a step of the past Project.',
    })
  })
})

describe('layOutPrecedentSteps', () => {
  test('runs the steps one after another, each as long as it took then', () => {
    const laidOut = layOutPrecedentSteps(procedure.steps, () => DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY)
    expect(laidOut.map((item) => [item.title, item.startOffsetWorkingDays, item.durationWorkingDays])).toEqual([
      ['Step plan', 0, 3],
      ['Step build', 3, 1],
    ])
  })

  test('starts a Work Item that began on a weekend on the next working day of its step', () => {
    const [laidOut] = layOutPrecedentSteps([
      step('plan', {
        actualStartDate: '2026-05-04',
        actualEndDate: '2026-05-12',
        done: [
          { workItemId: 'kickoff', title: 'Kickoff', href: '', statusCategory: 'completed', actualStartDate: '2026-05-04', actualEndDate: '2026-05-04' },
          { workItemId: 'tuesday', title: 'Tuesday', href: '', statusCategory: 'completed', actualStartDate: '2026-05-05', actualEndDate: '2026-05-05' },
          { workItemId: 'weekend', title: 'Weekend', href: '', statusCategory: 'completed', actualStartDate: '2026-05-09', actualEndDate: '2026-05-11' },
        ],
      }),
    ], () => DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY)
    // Monday to Friday: the weekend start counts the five working days before it, so it lands on Monday.
    expect(laidOut?.children?.map((child) => [child.title, child.startOffsetWorkingDays])).toEqual([
      ['Kickoff', 0],
      ['Tuesday', 1],
      ['Weekend', 5],
    ])
  })

  test('counts the days a step took with the calendar it had then', () => {
    const everyDay: WorkItemScheduleCalendarPolicy = { ...DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY, workingWeekdays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] }
    const steps = [step('weekend', { actualStartDate: '2026-05-08', actualEndDate: '2026-05-11' })]
    // Friday to Monday: four working days on a seven-day calendar, two on Monday to Friday.
    expect(layOutPrecedentSteps(steps, () => everyDay)[0]?.durationWorkingDays).toBe(4)
    expect(layOutPrecedentSteps(steps, () => DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY)[0]?.durationWorkingDays).toBe(2)
  })
})

describe('mergePrecedentCopyCharter', () => {
  const copy = {
    description: 'Lessons first',
    purpose: 'Move billing',
    plannedStartDate: '2027-01-04',
    plannedEndDate: '2027-01-06',
    tags: ['billing'],
  }

  test('fills a charter nobody saved with every field of the copy', () => {
    expect(mergePrecedentCopyCharter({ charter: { tags: [], repositoryUrls: [] }, saved: false }, copy))
      .toEqual({ ...copy, repositoryUrls: [] })
  })

  test('keeps a charter saved while the copy was unfinished exactly as saved', () => {
    expect(mergePrecedentCopyCharter({
      charter: {
        code: 'BILL',
        description: 'Edited by a member',
        owner: { userId: 'sato@example.com', displayName: 'Sato' },
        sponsor: { userId: 'kato@example.com', displayName: 'Kato' },
        plannedStartDate: '2027-02-01',
        tags: ['edited'],
        repositoryUrls: ['https://github.com/example/billing'],
      },
      saved: true,
    }, copy)).toEqual({
      code: 'BILL',
      description: 'Edited by a member',
      ownerUserId: 'sato@example.com',
      sponsorUserId: 'kato@example.com',
      plannedStartDate: '2027-02-01',
      tags: ['edited'],
      repositoryUrls: ['https://github.com/example/billing'],
    })
  })

  test('keeps fields a member cleared, such as every tag', () => {
    expect(mergePrecedentCopyCharter({ charter: { tags: [], repositoryUrls: [] }, saved: true }, copy))
      .toEqual({ tags: [], repositoryUrls: [] })
  })
})
