import type { ProjectWeeklyReportForm, WeeklyReportTemplate } from '@mukuroji/contracts'
import { expect, test } from 'bun:test'
import {
  readProjectWeeklyReportFormUseCase,
  saveProjectWeeklyReportFormUseCase,
  type ProjectWeeklyReportFormStore,
  type SaveProjectWeeklyReportFormStoreInput,
} from './project-weekly-report-form-use-cases'

/** Team and Project every case reads. */
const scope = { workspaceId: 'workspace-1', teamId: 'core-team', projectId: 'refero' }

/** Template at version 2, newer than the version the current form was copied from. */
const template: WeeklyReportTemplate = {
  templateId: 'tpl-1',
  name: 'Standard',
  version: 2,
  fields: [],
  autoItems: [],
  publishedAt: '2026-12-01T00:00:00.000Z',
  publishedBy: 'admin@example.com',
}

/**
 * Builds one stored form version.
 *
 * @param version - Form version.
 * @param effectiveFromWeek - First week the version applies to.
 * @param withTemplate - Whether the version was copied from version 1 of the template.
 * @returns The form version.
 */
function form(version: number, effectiveFromWeek: string, withTemplate: boolean): ProjectWeeklyReportForm {
  return {
    teamId: scope.teamId,
    projectId: scope.projectId,
    version,
    effectiveFromWeek,
    fields: [],
    autoItems: [],
    ...(withTemplate ? { template: { templateId: template.templateId, templateVersion: 1, name: template.name } } : {}),
    updatedAt: '2026-11-30T00:00:00.000Z',
    updatedBy: 'manager@example.com',
  }
}

/**
 * Builds a read-only store holding a current version and, optionally, a waiting version.
 *
 * @param current - Version in force this week.
 * @param upcoming - Version waiting for next week, if any.
 * @returns The store; writes are not expected and fail.
 */
function createStore(
  current: ProjectWeeklyReportForm,
  upcoming: ProjectWeeklyReportForm | null,
): ProjectWeeklyReportFormStore<never, never> {
  const head = upcoming ?? current
  /** Fails a write, which a read never makes. */
  const unexpected = () => Promise.reject(new Error('Unexpected write.'))
  return {
    getFormHead: () => Promise.resolve({ version: head.version, effectiveFromWeek: head.effectiveFromWeek }),
    getEffectiveForm: () => Promise.resolve(current),
    getFormVersion: (_scope, effectiveFromWeek, version) => Promise.resolve(
      [current, upcoming].find((candidate) =>
        candidate?.effectiveFromWeek === effectiveFromWeek && candidate.version === version
      ) ?? null,
    ),
    getTemplate: () => Promise.resolve(template),
    listTemplates: () => Promise.resolve([template]),
    saveForm: unexpected,
    createTemplate: unexpected,
    publishTemplate: unexpected,
  }
}

test('offers the newer template version while the form still uses the template', async () => {
  const response = await readProjectWeeklyReportFormUseCase(
    createStore(form(1, '2026-11-30', true), null),
    scope,
    '2026-11-30',
    { canEdit: true },
  )
  expect(response.latestTemplate).toEqual({ templateId: template.templateId, version: 2 })
})

test('stops offering a template the waiting change no longer uses', async () => {
  const response = await readProjectWeeklyReportFormUseCase(
    createStore(form(1, '2026-11-30', true), form(2, '2026-12-07', false)),
    scope,
    '2026-11-30',
    { canEdit: true },
  )
  expect(response.upcoming).toEqual(form(2, '2026-12-07', false))
  expect(response.upcoming?.template).toBeUndefined()
  expect(response.latestTemplate).toBeUndefined()
})

/**
 * Builds a store holding one Project's versions that records every save, as the persistence
 * port would after its version check passed.
 *
 * @param stored - Versions already saved, in version order.
 * @returns The store and the list of saves it received.
 */
function createWritableStore(stored: ProjectWeeklyReportForm[]) {
  const versions = [...stored]
  const saves: SaveProjectWeeklyReportFormStoreInput<string, string>[] = []
  /** Fails a template write, which a form save never makes. */
  const unexpected = () => Promise.reject(new Error('Unexpected write.'))
  const store: ProjectWeeklyReportFormStore<string, string> = {
    getFormHead: () => {
      const head = versions.at(-1)
      return Promise.resolve(head ? { version: head.version, effectiveFromWeek: head.effectiveFromWeek } : null)
    },
    getEffectiveForm: (_scope, weekStart) => Promise.resolve(
      versions.filter((candidate) => candidate.effectiveFromWeek <= weekStart).at(-1) ?? null,
    ),
    getFormVersion: (_scope, effectiveFromWeek, version) => Promise.resolve(
      versions.find((candidate) => candidate.effectiveFromWeek === effectiveFromWeek && candidate.version === version) ??
        null,
    ),
    getTemplate: () => Promise.resolve(template),
    listTemplates: () => Promise.resolve([template]),
    saveForm: (input) => {
      saves.push(input)
      versions.push(input.next)
      return Promise.resolve()
    },
    createTemplate: unexpected,
    publishTemplate: unexpected,
  }
  return { store, saves }
}

/**
 * Builds the save options of a request made in the week starting 2026-11-30.
 *
 * @param nextWeekStart - First day of the next week as the request read it.
 * @param currentWeekAtCommit - First day of the week when the save commits.
 * @returns The save options.
 */
function saveOptions(nextWeekStart: string, currentWeekAtCommit = '2026-11-30') {
  return {
    now: '2026-12-03T00:00:00.000Z',
    weekStart: '2026-11-30',
    nextWeekStart,
    readCurrentWeekStart: () => currentWeekAtCommit,
    updatedBy: 'manager@example.com',
    callerAuthorization: ['fence'],
    auditContext: 'audit',
  }
}

test('never saves a version for a week before the version already waiting', async () => {
  // The waiting version was saved for a Tuesday week; the Workspace now starts weeks on Monday.
  const { store, saves } = createWritableStore([form(1, '2026-12-08', false)])
  const body = { expectedVersion: 1, fields: [], autoItems: ['recorded-time'] }

  const response = await saveProjectWeeklyReportFormUseCase(store, scope, body, saveOptions('2026-12-07'))
  expect(response.upcoming).toMatchObject({ version: 2, effectiveFromWeek: '2026-12-08' })
  expect(saves.map((save) => save.next.effectiveFromWeek)).toEqual(['2026-12-08'])

  // The lost response is retried: the same rule finds the version it saved.
  const retried = await saveProjectWeeklyReportFormUseCase(store, scope, body, saveOptions('2026-12-07'))
  expect(retried.upcoming).toMatchObject({ version: 2, effectiveFromWeek: '2026-12-08' })
  expect(saves).toHaveLength(1)
})

test('applies a save from the next week when the waiting version is not later', async () => {
  const { store } = createWritableStore([form(1, '2026-11-30', false)])

  const response = await saveProjectWeeklyReportFormUseCase(
    store,
    scope,
    { expectedVersion: 1, fields: [], autoItems: [] },
    saveOptions('2026-12-07'),
  )
  expect(response.upcoming).toMatchObject({ version: 2, effectiveFromWeek: '2026-12-07' })
})

test('refuses a save when the week it applies from started before it commits', async () => {
  const { store, saves } = createWritableStore([])

  const failure = saveProjectWeeklyReportFormUseCase(
    store,
    scope,
    { expectedVersion: 0, fields: [], autoItems: [] },
    saveOptions('2026-12-07', '2026-12-07'),
  )
  await expect(failure).rejects.toMatchObject({ status: 409, code: 'WeeklyReportFormWeekChanged' })
  expect(saves).toEqual([])
})

test('refuses a retry once the version it saved is already in force', async () => {
  // Saved last week for this week, and retried only now.
  const { store, saves } = createWritableStore([form(1, '2026-11-30', false)])

  const failure = saveProjectWeeklyReportFormUseCase(
    store,
    scope,
    { expectedVersion: 0, fields: [], autoItems: [] },
    saveOptions('2026-12-07'),
  )
  await expect(failure).rejects.toMatchObject({ status: 409, code: 'WeeklyReportFormConflict' })
  expect(saves).toEqual([])
})
