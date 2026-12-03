import type { ProjectWeeklyReportForm, WeeklyReportTemplate } from '@mukuroji/contracts'
import { expect, test } from 'bun:test'
import {
  readProjectWeeklyReportFormUseCase,
  type ProjectWeeklyReportFormStore,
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
  expect(response.upcoming?.template).toBeUndefined()
  expect(response.latestTemplate).toBeUndefined()
})
