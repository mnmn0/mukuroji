import { describe, expect, test } from 'bun:test'
import {
  compareWeeklyReportTemplates,
  parseCreateWeeklyReportTemplateRequest,
  parseProjectWeeklyReportForm,
  parsePublishWeeklyReportTemplateRequest,
  parseSaveProjectWeeklyReportFormRequest,
  parseWeeklyReportAnswerValues,
  parseWeeklyReportFormContent,
  parseWeeklyReportTemplate,
  readWeeklyReportProjectAnswers,
  weeklyReportAutoItemSection,
  WEEKLY_REPORT_AUTO_ITEMS,
  WEEKLY_REPORT_LONG_TEXT_ANSWER_MAX_LENGTH,
  WEEKLY_REPORT_SHORT_TEXT_ANSWER_MAX_LENGTH,
  type ProjectWeeklyReportForm,
  type WeeklyReportFormField,
  type WeeklyReportTemplate,
} from '../src/project-weekly-report-forms'
import { parseWeeklyReportProjectAnswersInputs, WEEKLY_REPORT_FIELD_KINDS, WEEKLY_REPORT_SECTION_NAMES } from '../src/weekly-reports'

/**
 * Builds one written question for tests.
 *
 * @param overrides - Fields replacing the defaults.
 * @returns One question.
 */
function field(overrides: Partial<WeeklyReportFormField> = {}): WeeklyReportFormField {
  return { fieldId: 'mood', label: 'How was the week?', kind: 'short-text', required: false, ...overrides }
}

/**
 * Builds one stored Project form for tests.
 *
 * @param overrides - Fields replacing the defaults.
 * @returns One form version.
 */
function form(overrides: Partial<ProjectWeeklyReportForm> = {}): ProjectWeeklyReportForm {
  return {
    teamId: 'core-team',
    projectId: 'refero',
    version: 1,
    effectiveFromWeek: '2026-12-07',
    fields: [field()],
    autoItems: ['completed-work'],
    updatedAt: '2026-12-03T00:00:00.000Z',
    updatedBy: 'pm@example.com',
    ...overrides,
  }
}

/**
 * Builds one stored template for tests.
 *
 * @param overrides - Fields replacing the defaults.
 * @returns One template.
 */
function template(overrides: Partial<WeeklyReportTemplate> = {}): WeeklyReportTemplate {
  return {
    templateId: 'template-1',
    name: 'Standard',
    version: 1,
    fields: [field()],
    autoItems: ['completed-work'],
    publishedAt: '2026-12-03T00:00:00.000Z',
    publishedBy: 'admin@example.com',
    ...overrides,
  }
}

describe('weekly report form items', () => {
  test('offers the seven input kinds and the six automatic items', () => {
    expect(WEEKLY_REPORT_FIELD_KINDS).toHaveLength(7)
    expect(WEEKLY_REPORT_AUTO_ITEMS).toHaveLength(6)
  })

  test('maps the Work Item automatic items onto the weekly report sections', () => {
    expect(WEEKLY_REPORT_AUTO_ITEMS.map((item) => weeklyReportAutoItemSection(item)))
      .toEqual([...WEEKLY_REPORT_SECTION_NAMES, undefined, undefined])
  })
})

describe('parseWeeklyReportFormContent', () => {
  test('trims labels and options and defaults the empty form', () => {
    const parsed = parseWeeklyReportFormContent({
      fields: [{ fieldId: 'risk', label: '  Any risks? ', kind: 'select', required: true, options: [' Yes ', 'No'] }],
      autoItems: ['completed-work', 'recorded-time'],
    })
    expect(parsed).toEqual({
      ok: true,
      value: {
        fields: [{ fieldId: 'risk', label: 'Any risks?', kind: 'select', required: true, options: ['Yes', 'No'] }],
        autoItems: ['completed-work', 'recorded-time'],
      },
    })
    expect(parseWeeklyReportFormContent({})).toEqual({ ok: true, value: { fields: [], autoItems: [] } })
  })

  test('refuses more than five questions, repeats, and unknown automatic items', () => {
    const many = Array.from({ length: 6 }, (_, index) => field({ fieldId: `q${index}` }))
    expect(parseWeeklyReportFormContent({ fields: many }).ok).toBe(false)
    expect(parseWeeklyReportFormContent({ fields: [field(), field()] }))
      .toEqual({ ok: false, message: 'Question "mood" is listed twice.' })
    expect(parseWeeklyReportFormContent({ autoItems: ['completed-work', 'completed-work'] }).ok).toBe(false)
    expect(parseWeeklyReportFormContent({ autoItems: ['everything'] }).ok).toBe(false)
  })

  test('requires options for select and checkbox and forbids them elsewhere', () => {
    expect(parseWeeklyReportFormContent({ fields: [field({ kind: 'select' })] }).ok).toBe(false)
    expect(parseWeeklyReportFormContent({ fields: [field({ kind: 'checkbox', options: [] })] }).ok).toBe(false)
    expect(parseWeeklyReportFormContent({ fields: [field({ kind: 'checkbox', options: ['a', 'a'] })] }).ok).toBe(false)
    expect(parseWeeklyReportFormContent({ fields: [field({ kind: 'number', options: ['a'] })] }).ok).toBe(false)
    expect(parseWeeklyReportFormContent({ fields: [field({ kind: 'yes-no' })] }).ok).toBe(true)
  })

  test('keeps each option on one line, so the editor can show it unchanged', () => {
    for (const option of ['A\nB', 'A\r\nB', 'A B']) {
      expect(parseWeeklyReportFormContent({ fields: [field({ kind: 'select', options: [option] })] }).ok).toBe(false)
    }
    expect(parseWeeklyReportFormContent({ fields: [field({ kind: 'select', options: ['A', 'B'] })] }).ok).toBe(true)
  })

  test('refuses a question whose ID, label, or required flag is unusable', () => {
    expect(parseWeeklyReportFormContent({ fields: [field({ fieldId: 'a b' })] }).ok).toBe(false)
    expect(parseWeeklyReportFormContent({ fields: [field({ fieldId: '-lead' })] }).ok).toBe(false)
    expect(parseWeeklyReportFormContent({ fields: [field({ label: '   ' })] }).ok).toBe(false)
    expect(parseWeeklyReportFormContent({ fields: [field({ label: 'a'.repeat(81) })] }).ok).toBe(false)
    expect(parseWeeklyReportFormContent({ fields: [{ fieldId: 'q', label: 'Q', kind: 'date' }] }).ok).toBe(false)
  })
})

describe('parseSaveProjectWeeklyReportFormRequest', () => {
  test('keeps the content the client sent with the template it was copied from', () => {
    expect(parseSaveProjectWeeklyReportFormRequest({
      expectedVersion: 0,
      fields: [field()],
      autoItems: [],
      template: { templateId: 'template-1', templateVersion: 2 },
    })).toEqual({
      ok: true,
      value: {
        expectedVersion: 0,
        fields: [field()],
        autoItems: [],
        template: { templateId: 'template-1', templateVersion: 2 },
      },
    })
  })

  test('refuses a missing version and a half-named template', () => {
    expect(parseSaveProjectWeeklyReportFormRequest({ fields: [] }).ok).toBe(false)
    expect(parseSaveProjectWeeklyReportFormRequest({ expectedVersion: -1 }).ok).toBe(false)
    expect(parseSaveProjectWeeklyReportFormRequest({ expectedVersion: 0, template: { templateId: 't' } }).ok).toBe(false)
    expect(parseSaveProjectWeeklyReportFormRequest({ expectedVersion: 0, template: { templateVersion: 1 } }).ok).toBe(false)
    expect(parseSaveProjectWeeklyReportFormRequest({ expectedVersion: 0, template: { templateId: 't', templateVersion: 0 } }).ok).toBe(false)
  })
})

describe('template requests', () => {
  test('trims the name and requires a version to publish', () => {
    expect(parseCreateWeeklyReportTemplateRequest({ name: '  Standard ', fields: [], autoItems: [] }))
      .toEqual({ ok: true, value: { name: 'Standard', fields: [], autoItems: [] } })
    expect(parseCreateWeeklyReportTemplateRequest({ fields: [] }).ok).toBe(false)
    expect(parsePublishWeeklyReportTemplateRequest({ name: 'Standard' }).ok).toBe(false)
    expect(parsePublishWeeklyReportTemplateRequest({ expectedVersion: 1, name: 'Standard', autoItems: ['recorded-time'] }))
      .toEqual({ ok: true, value: { expectedVersion: 1, name: 'Standard', fields: [], autoItems: ['recorded-time'] } })
  })

  test('sorts templates by name and then by ID', () => {
    const templates = [template({ templateId: 'b', name: 'Same' }), template({ templateId: 'a', name: 'Same' }), template({ name: 'Early' })]
    expect([...templates].sort(compareWeeklyReportTemplates).map((item) => item.templateId))
      .toEqual(['template-1', 'a', 'b'])
  })
})

describe('parseProjectWeeklyReportForm', () => {
  test('accepts a stored version and its template reference', () => {
    const stored = form({ template: { templateId: 'template-1', templateVersion: 1, name: 'Standard' } })
    expect(parseProjectWeeklyReportForm(stored)).toEqual(stored)
  })

  test('refuses a row whose identity, week, or content is malformed', () => {
    expect(parseProjectWeeklyReportForm(form({ version: 0 }))).toBeUndefined()
    expect(parseProjectWeeklyReportForm(form({ effectiveFromWeek: '2026-02-30' }))).toBeUndefined()
    expect(parseProjectWeeklyReportForm(form({ updatedAt: '2026-12-03' }))).toBeUndefined()
    expect(parseProjectWeeklyReportForm(form({ teamId: '' }))).toBeUndefined()
    expect(parseProjectWeeklyReportForm({ ...form(), fields: [{ ...field(), label: ' padded ' }] })).toBeUndefined()
    expect(parseProjectWeeklyReportForm({ ...form(), fields: [{ ...field(), extra: 1 }] })).toBeUndefined()
    expect(parseProjectWeeklyReportForm({ ...form(), template: { templateId: 't', templateVersion: 1 } })).toBeUndefined()
  })

  test('refuses a stored template whose name was not normalized', () => {
    expect(parseWeeklyReportTemplate(template())).toEqual(template())
    expect(parseWeeklyReportTemplate(template({ name: ' Standard ' }))).toBeUndefined()
    expect(parseWeeklyReportTemplate(template({ version: 1.5 }))).toBeUndefined()
    expect(parseWeeklyReportTemplate(template({ publishedBy: '' }))).toBeUndefined()
  })
})

describe('parseWeeklyReportAnswerValues', () => {
  /** One question of every kind, used to check each answer rule. */
  const fields: WeeklyReportFormField[] = [
    field({ fieldId: 'summary', kind: 'short-text', required: true }),
    field({ fieldId: 'detail', kind: 'long-text' }),
    field({ fieldId: 'health', kind: 'select', options: ['green', 'red'] }),
    field({ fieldId: 'tags', kind: 'checkbox', options: ['api', 'web'] }),
    field({ fieldId: 'hours', kind: 'number' }),
  ]

  test('normalizes each kind and leaves out unanswered optional questions', () => {
    expect(parseWeeklyReportAnswerValues(fields, {
      summary: '  Shipped the form  ',
      health: 'green',
      tags: ['web', 'api'],
      hours: 7.5,
      detail: '   ',
    })).toEqual({
      ok: true,
      value: { summary: 'Shipped the form', health: 'green', tags: ['web', 'api'], hours: 7.5 },
    })
  })

  test('keeps a false yes-no answer and a zero as answers', () => {
    const kinds: WeeklyReportFormField[] = [
      field({ fieldId: 'done', kind: 'yes-no', required: true }),
      field({ fieldId: 'count', kind: 'number', required: true }),
      field({ fieldId: 'day', kind: 'date' }),
    ]
    expect(parseWeeklyReportAnswerValues(kinds, { done: false, count: 0, day: '2026-12-07' }))
      .toEqual({ ok: true, value: { done: false, count: 0, day: '2026-12-07' } })
  })

  test('requires every required question and refuses unknown keys', () => {
    expect(parseWeeklyReportAnswerValues(fields, { health: 'green' }))
      .toEqual({ ok: false, message: '"summary" must be answered.' })
    expect(parseWeeklyReportAnswerValues(fields, { summary: 'ok', other: 'x' }))
      .toEqual({ ok: false, message: '"other" is not a question of this weekly report form.' })
    expect(parseWeeklyReportAnswerValues(fields, [])).toEqual({
      ok: false,
      message: 'answers must be an object keyed by question ID.',
    })
    expect(parseWeeklyReportAnswerValues([], undefined)).toEqual({ ok: true, value: {} })
  })

  test('treats a question named like an inherited property as unanswered', () => {
    const inherited = [field({ fieldId: 'constructor', kind: 'short-text' })]
    expect(parseWeeklyReportAnswerValues(inherited, {})).toEqual({ ok: true, value: {} })
    expect(parseWeeklyReportAnswerValues([{ ...inherited[0], required: true }], {}))
      .toEqual({ ok: false, message: '"constructor" must be answered.' })
    expect(parseWeeklyReportAnswerValues(inherited, { constructor: 'Set up CI' }))
      .toEqual({ ok: true, value: { constructor: 'Set up CI' } })
  })

  test('refuses a value that does not match its kind', () => {
    const answer = (values: Record<string, unknown>) =>
      parseWeeklyReportAnswerValues(fields, { summary: 'ok', ...values }).ok
    expect(answer({ summary: 'a'.repeat(WEEKLY_REPORT_SHORT_TEXT_ANSWER_MAX_LENGTH + 1) })).toBe(false)
    expect(answer({ detail: 'a'.repeat(WEEKLY_REPORT_LONG_TEXT_ANSWER_MAX_LENGTH + 1) })).toBe(false)
    expect(answer({ health: 'amber' })).toBe(false)
    expect(answer({ tags: ['api', 'api'] })).toBe(false)
    expect(answer({ tags: ['mobile'] })).toBe(false)
    expect(answer({ tags: 'api' })).toBe(false)
    expect(answer({ hours: Number.POSITIVE_INFINITY })).toBe(false)
    expect(answer({ hours: '7' })).toBe(false)
    expect(answer({ detail: 'a\u0000b' })).toBe(false)
    expect(parseWeeklyReportAnswerValues([field({ fieldId: 'day', kind: 'date' })], { day: '2026-13-01' }).ok).toBe(false)
    expect(parseWeeklyReportAnswerValues([field({ fieldId: 'ok', kind: 'yes-no' })], { ok: 'yes' }).ok).toBe(false)
  })
})

describe('weekly report Project answers', () => {
  test('checks the shape and size of the answers a submission sends', () => {
    expect(parseWeeklyReportProjectAnswersInputs([{ projectId: 'p', formVersion: 1, values: { a: 'x' } }]))
      .toEqual({ ok: true, value: [{ projectId: 'p', formVersion: 1, values: { a: 'x' } }] })
    expect(parseWeeklyReportProjectAnswersInputs([{ projectId: 'p', formVersion: 1, values: {} }, { projectId: 'p', formVersion: 1, values: {} }]).ok).toBe(false)
    expect(parseWeeklyReportProjectAnswersInputs([{ projectId: 'p', formVersion: 0, values: {} }]).ok).toBe(false)
    expect(parseWeeklyReportProjectAnswersInputs([{ projectId: 'p', formVersion: 1, values: [] }]).ok).toBe(false)
    expect(parseWeeklyReportProjectAnswersInputs(Array.from({ length: 21 }, (_, index) => ({ projectId: `p${index}`, formVersion: 1, values: {} }))).ok).toBe(false)
    expect(parseWeeklyReportProjectAnswersInputs([{ projectId: 'p', formVersion: 1, values: { a: 'x'.repeat(64_000) } }]).ok).toBe(false)
  })

  test('reads returned answers against the questions kept with them', () => {
    const answers = [{
      projectId: 'p',
      formVersion: 2,
      fields: [{ fieldId: 'mood', label: 'Mood', kind: 'select', options: ['good', 'bad'] }, { fieldId: 'risk', label: 'Risks?', kind: 'yes-no' }],
      values: { mood: 'good', risk: false },
    }]
    expect(readWeeklyReportProjectAnswers(answers)).toEqual(answers)
    expect(readWeeklyReportProjectAnswers([{ ...answers[0], values: { mood: 'fine' } }])).toBeUndefined()
    expect(readWeeklyReportProjectAnswers([{ ...answers[0], fields: [{ fieldId: 'mood', label: 'Mood', kind: 'color' }] }])).toBeUndefined()
    expect(readWeeklyReportProjectAnswers(undefined)).toBeUndefined()
  })
})
