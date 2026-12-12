import type { WeeklyReportFormField, WeeklyReportTemplate } from '@mukuroji/contracts'
import { afterEach, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  readProjectWeeklyReportFormResponse,
  saveProjectWeeklyReportForm,
} from '../src/features/weekly-report-forms/api/projectWeeklyReportForms'
import {
  isWeeklyReportFormConflict,
  WeeklyReportFormApiError,
} from '../src/features/weekly-report-forms/api/weeklyReportFormRequest'
import { readWeeklyReportTemplateListResponse } from '../src/features/weekly-report-forms/api/weeklyReportTemplates'
import {
  weeklyReportCurrentFormFixture,
  weeklyReportFormResponseFixture,
  weeklyReportTemplateFixtures,
  weeklyReportUpcomingFormFixture,
} from '../src/features/weekly-report-forms/fixtures'
import {
  addWeeklyReportField,
  canAddWeeklyReportField,
  changeWeeklyReportField,
  copyWeeklyReportTemplateIntoDraft,
  createEmptyWeeklyReportFormDraft,
  createWeeklyReportFieldId,
  findWeeklyReportFormDraftProblem,
  moveWeeklyReportField,
  removeWeeklyReportField,
  restartWeeklyReportTemplateDraft,
  sameWeeklyReportFormItems,
  toProjectWeeklyReportFormDraft,
  toSaveProjectWeeklyReportFormRequest,
  toWeeklyReportFormContent,
  toWeeklyReportTemplateDraft,
  toggleWeeklyReportAutoItem,
  validateWeeklyReportFormDraft,
  weeklyReportFormHeadVersion,
  weeklyReportLatestTemplateNotice,
  type WeeklyReportFormDraft,
} from '../src/features/weekly-report-forms/model/weeklyReportFormDraft'
import { ProjectWeeklyReportPanel } from '../src/features/weekly-report-forms/ui/ProjectWeeklyReportPanel'
import { WeeklyReportTemplatesPanel } from '../src/features/weekly-report-forms/ui/WeeklyReportTemplatesPanel'
import { ProjectWeeklyReportFormEditor } from '../src/features/weekly-report-forms/ui/ProjectWeeklyReportFormEditor'
import { fillWeeklyReportMessage } from '../src/features/weekly-report-forms/model/weeklyReportFormLabels'
import { createTranslator } from '../src/shared/i18n/i18n'

const originalFetch = globalThis.fetch
const t = createTranslator('ja')

afterEach(() => {
  globalThis.fetch = originalFetch
})

/**
 * Renders the Project panel with no-op actions.
 *
 * @param props - Panel inputs that differ from a manager's loaded read.
 * @returns Static markup.
 */
function renderPanel(props: Partial<Parameters<typeof ProjectWeeklyReportPanel>[0]> = {}) {
  return renderToStaticMarkup(
    <ProjectWeeklyReportPanel
      hasLoadError={false}
      locale="ja"
      onRefreshTemplates={() => undefined}
      onReload={() => undefined}
      onSave={() => undefined}
      response={weeklyReportFormResponseFixture}
      saveState={{ kind: 'idle' }}
      t={t}
      templates={weeklyReportTemplateFixtures}
      {...props}
    />,
  )
}

/**
 * Renders the Workspace template panel with no-op actions.
 *
 * @param props - Panel inputs that differ from an administrator's loaded read.
 * @returns Static markup.
 */
function renderTemplatesPanel(props: Partial<Parameters<typeof WeeklyReportTemplatesPanel>[0]> = {}) {
  return renderToStaticMarkup(
    <WeeklyReportTemplatesPanel
      canEdit
      hasLoadError={false}
      isLoading={false}
      onPublish={async () => true}
      onReload={async () => weeklyReportTemplateFixtures}
      saveState={{ kind: 'idle' }}
      t={t}
      templates={weeklyReportTemplateFixtures}
      {...props}
    />,
  )
}

/**
 * Builds a draft of two items whose identifiers are fixed, so order assertions stay readable.
 *
 * @returns The draft.
 */
function twoFieldDraft(): WeeklyReportFormDraft {
  return addWeeklyReportField(addWeeklyReportField(createEmptyWeeklyReportFormDraft(), 'one'), 'two')
}

describe('Project weekly report form API', () => {
  test('reads a response and keeps both versions', () => {
    const response = readProjectWeeklyReportFormResponse(
      JSON.parse(JSON.stringify(weeklyReportFormResponseFixture)),
      'core-team',
      'refero',
    )
    expect(response.current?.version).toBe(3)
    expect(response.upcoming?.fields.at(-1)?.fieldId).toBe('handover')
    expect(response.latestTemplate).toEqual({ templateId: 'tpl-standard', version: 3 })
    expect(response.canEdit).toBe(true)
  })

  test('reads a Project with no decided items', () => {
    const response = readProjectWeeklyReportFormResponse(
      { teamId: 'core-team', projectId: 'refero', weekStart: '2026-11-30', current: null, upcoming: null, canEdit: false },
      'core-team',
      'refero',
    )
    expect(response.current).toBeNull()
    expect(response.upcoming).toBeNull()
    expect(response.latestTemplate).toBeUndefined()
  })

  test('refuses a response for another Project and a malformed version', () => {
    expect(() => readProjectWeeklyReportFormResponse(weeklyReportFormResponseFixture, 'core-team', 'atlas')).toThrow(WeeklyReportFormApiError)
    expect(() => readProjectWeeklyReportFormResponse(
      {
        ...weeklyReportFormResponseFixture,
        current: { ...weeklyReportCurrentFormFixture, fields: [{ fieldId: 'bad id', label: 'x', kind: 'short-text', required: false }] },
      },
      'core-team',
      'refero',
    )).toThrow(WeeklyReportFormApiError)
  })

  test('sends the save body with its idempotency key and reports a conflict', async () => {
    const requests: { url: string, init?: RequestInit }[] = []
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), ...(init === undefined ? {} : { init }) })
      return new Response(JSON.stringify(weeklyReportFormResponseFixture), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof globalThis.fetch
    const request = toSaveProjectWeeklyReportFormRequest(
      toProjectWeeklyReportFormDraft(weeklyReportFormResponseFixture),
      toWeeklyReportFormContent(toProjectWeeklyReportFormDraft(weeklyReportFormResponseFixture)),
      4,
    )
    const saved = await saveProjectWeeklyReportForm('token', 'core-team', 'refero', request, {
      idempotencyKey: 'key-1',
      correlationId: 'key-1',
    })
    expect(saved.upcoming?.version).toBe(4)
    const sent = requests[0]
    expect(sent?.url).toContain('/teams/core-team/projects/refero/weekly-report-form')
    expect(sent?.init?.method).toBe('PUT')
    expect(new Headers(sent?.init?.headers).get('Idempotency-Key')).toBe('key-1')
    expect(JSON.parse(String(sent?.init?.body))).toMatchObject({
      expectedVersion: 4,
      template: { templateId: 'tpl-standard', templateVersion: 2 },
    })

    globalThis.fetch = (async () => new Response(
      JSON.stringify({ code: 'WeeklyReportFormConflict', message: 'changed' }),
      { status: 409 },
    )) as typeof globalThis.fetch
    const failure = await saveProjectWeeklyReportForm('token', 'core-team', 'refero', request, {
      idempotencyKey: 'key-2',
      correlationId: 'key-2',
    }).catch((error: unknown) => error)
    expect(isWeeklyReportFormConflict(failure)).toBe(true)
  })

  test('reads the templates by name and refuses a malformed one', () => {
    const list = readWeeklyReportTemplateListResponse({
      templates: [weeklyReportTemplateFixtures[1], weeklyReportTemplateFixtures[0]],
      canEdit: true,
    })
    expect(list.templates.map((template) => template.templateId)).toEqual(['tpl-standard', 'tpl-light'])
    expect(() => readWeeklyReportTemplateListResponse({ templates: [{ templateId: 'x' }], canEdit: true })).toThrow(WeeklyReportFormApiError)
  })
})

describe('weekly report item editor model', () => {
  test('starts from the version waiting for next week', () => {
    const draft = toProjectWeeklyReportFormDraft(weeklyReportFormResponseFixture)
    expect(draft.fields.map((field) => field.fieldId)).toEqual(['risk', 'mood', 'handover'])
    expect(draft.template).toEqual({ templateId: 'tpl-standard', templateVersion: 2 })
    expect(toProjectWeeklyReportFormDraft({ current: weeklyReportCurrentFormFixture, upcoming: null }).fields).toHaveLength(2)
    expect(toProjectWeeklyReportFormDraft({ current: null, upcoming: null })).toEqual({ fields: [], autoItems: [] })
  })

  test('sends the head version as expectedVersion', () => {
    expect(weeklyReportFormHeadVersion(weeklyReportFormResponseFixture)).toBe(4)
    expect(weeklyReportFormHeadVersion({ current: weeklyReportCurrentFormFixture, upcoming: null })).toBe(3)
    expect(weeklyReportFormHeadVersion({ current: null, upcoming: weeklyReportUpcomingFormFixture })).toBe(4)
    expect(weeklyReportFormHeadVersion({ current: null, upcoming: null })).toBe(0)
    expect(weeklyReportFormHeadVersion(undefined)).toBe(0)
  })

  test('adds items up to the limit and keeps existing identifiers', () => {
    let draft = createEmptyWeeklyReportFormDraft()
    for (let index = 0; index < 6; index += 1) draft = addWeeklyReportField(draft, `f${index}`)
    expect(draft.fields.map((field) => field.fieldId)).toEqual(['f0', 'f1', 'f2', 'f3', 'f4'])
    expect(canAddWeeklyReportField(draft)).toBe(false)
    const existing = toProjectWeeklyReportFormDraft(weeklyReportFormResponseFixture)
    expect(addWeeklyReportField(existing, 'extra').fields.map((field) => field.fieldId))
      .toEqual(['risk', 'mood', 'handover', 'extra'])
  })

  test('moves an item and stops at either end', () => {
    const draft = twoFieldDraft()
    expect(moveWeeklyReportField(draft, 'two', -1).fields.map((field) => field.fieldId)).toEqual(['two', 'one'])
    expect(moveWeeklyReportField(draft, 'one', -1).fields.map((field) => field.fieldId)).toEqual(['one', 'two'])
    expect(moveWeeklyReportField(draft, 'two', 1).fields.map((field) => field.fieldId)).toEqual(['one', 'two'])
    expect(removeWeeklyReportField(draft, 'one').fields.map((field) => field.fieldId)).toEqual(['two'])
  })

  test('turns automatic items on and off in report order', () => {
    const draft = toggleWeeklyReportAutoItem(
      toggleWeeklyReportAutoItem(createEmptyWeeklyReportFormDraft(), 'recorded-time'),
      'completed-work',
    )
    expect(draft.autoItems).toEqual(['completed-work', 'recorded-time'])
    expect(toggleWeeklyReportAutoItem(draft, 'completed-work').autoItems).toEqual(['recorded-time'])
  })

  test('reads options from the typed lines and validates the result', () => {
    const draft = changeWeeklyReportField(twoFieldDraft(), 'one', {
      label: '進み具合',
      kind: 'select',
      optionsText: ' 順調 \n\nやや遅れ\n',
    })
    expect(toWeeklyReportFormContent(draft).fields[0]?.options).toEqual(['順調', 'やや遅れ'])
    // The second item still has no name, so the save is blocked with the contract's message.
    const blocked = validateWeeklyReportFormDraft(draft)
    expect(blocked.ok).toBe(false)
    expect(blocked.ok ? '' : blocked.message).toContain('"two"')
    const complete = changeWeeklyReportField(draft, 'two', { label: '一言' })
    expect(validateWeeklyReportFormDraft(complete).ok).toBe(true)
    // A select with no option is refused before the request is sent.
    expect(validateWeeklyReportFormDraft(changeWeeklyReportField(complete, 'one', { optionsText: '' })).ok).toBe(false)
  })

  test('explains a draft that cannot be saved in the display locale, by item position', () => {
    const named = changeWeeklyReportField(twoFieldDraft(), 'one', { label: '進み具合', kind: 'select', optionsText: '' })
    expect(findWeeklyReportFormDraftProblem(named)).toEqual({ kind: 'options-missing', item: 1 })
    const repeated = changeWeeklyReportField(named, 'one', { optionsText: '順調\n順調' })
    expect(findWeeklyReportFormDraftProblem(repeated)).toEqual({ kind: 'option-repeated', item: 1 })
    const firstDone = changeWeeklyReportField(repeated, 'one', { optionsText: '順調\n遅れ' })
    expect(findWeeklyReportFormDraftProblem(firstDone)).toEqual({ kind: 'label-missing', item: 2 })
    const tooLong = changeWeeklyReportField(firstDone, 'two', { label: 'あ'.repeat(81) })
    expect(findWeeklyReportFormDraftProblem(tooLong)).toEqual({ kind: 'item-invalid', item: 2 })
    expect(findWeeklyReportFormDraftProblem(changeWeeklyReportField(firstDone, 'two', { label: '一言' }))).toBeUndefined()

    // The editor shows the localized message, never the contract's text or the generated item ID.
    const markup = renderToStaticMarkup(
      <ProjectWeeklyReportFormEditor
        initialDraft={firstDone}
        locale="ja"
        onRefreshTemplates={() => undefined}
        onReload={() => undefined}
        onSave={() => undefined}
        saveState={{ kind: 'idle' }}
        t={createTranslator('ja')}
      />,
    )
    expect(markup).toContain('2 番目の項目に名前を入れてください。')
    expect(markup).not.toContain('"two"')
  })

  test('copies a template and keeps the reference after a change', () => {
    const template = weeklyReportTemplateFixtures[0]
    if (!template) throw new Error('fixture missing')
    const copied = copyWeeklyReportTemplateIntoDraft(template)
    expect(copied.template).toEqual({ templateId: 'tpl-standard', templateVersion: 3 })
    expect(copied.fields.map((field) => field.fieldId)).toEqual(['risk', 'mood', 'help'])
    expect(copied.fields[1]?.optionsText).toBe('順調\nやや遅れ\n遅れ')
    const edited = changeWeeklyReportField(copied, 'risk', { label: '困りごと' })
    const content = validateWeeklyReportFormDraft(edited)
    expect(content.ok).toBe(true)
    expect(content.ok ? toSaveProjectWeeklyReportFormRequest(edited, content.value, 2) : undefined).toMatchObject({
      expectedVersion: 2,
      template: { templateId: 'tpl-standard', templateVersion: 3 },
    })
  })

  test('creates a field identifier the contract accepts', () => {
    const fieldId = createWeeklyReportFieldId()
    expect(fieldId).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u)
    expect(fieldId.length).toBeLessThanOrEqual(64)
    const draft = addWeeklyReportField(createEmptyWeeklyReportFormDraft())
    expect(validateWeeklyReportFormDraft(changeWeeklyReportField(draft, draft.fields[0]?.fieldId ?? '', { label: '一言' })).ok).toBe(true)
  })

  test('tells apart a waiting version that asks the same items', () => {
    expect(sameWeeklyReportFormItems(weeklyReportCurrentFormFixture, weeklyReportCurrentFormFixture)).toBe(true)
    expect(sameWeeklyReportFormItems(weeklyReportCurrentFormFixture, weeklyReportUpcomingFormFixture)).toBe(false)
    expect(sameWeeklyReportFormItems(null, weeklyReportCurrentFormFixture)).toBe(false)
    expect(sameWeeklyReportFormItems(null, null)).toBe(true)
  })

  test('offers the newer template version only once the cached list holds it', () => {
    const latestTemplate = weeklyReportFormResponseFixture.latestTemplate
    expect(weeklyReportLatestTemplateNotice(latestTemplate, weeklyReportTemplateFixtures))
      .toEqual({ kind: 'apply', template: weeklyReportTemplateFixtures[0] })
    // The cached list is behind the version the response advertises, so copying it would put back
    // the items the Project already has.
    const stale = weeklyReportTemplateFixtures.map((template) => ({ ...template, version: 1 }))
    expect(weeklyReportLatestTemplateNotice(latestTemplate, stale)).toEqual({ kind: 'stale', version: 3 })
    expect(weeklyReportLatestTemplateNotice(latestTemplate, undefined)).toEqual({ kind: 'stale', version: 3 })
    expect(weeklyReportLatestTemplateNotice(latestTemplate, [])).toEqual({ kind: 'stale', version: 3 })
    // A list read after the response may already be past the advertised version.
    const ahead = weeklyReportTemplateFixtures.map((template) => ({ ...template, version: 4 }))
    expect(weeklyReportLatestTemplateNotice(latestTemplate, ahead)).toEqual({ kind: 'apply', template: ahead[0] })
    expect(weeklyReportLatestTemplateNotice(undefined, weeklyReportTemplateFixtures)).toBeUndefined()
  })

  test('restarts an open template draft from the version that came back', () => {
    const template = weeklyReportTemplateFixtures[1]
    if (!template) throw new Error('fixture missing')
    const editing = toWeeklyReportTemplateDraft(template)
    const published: WeeklyReportTemplate = {
      ...template,
      name: '軽量（改訂）',
      version: 2,
      fields: [...template.fields, { fieldId: 'extra', label: '追記', kind: 'short-text', required: false }],
    }
    const restarted = restartWeeklyReportTemplateDraft(editing, [published])
    expect(restarted?.expectedVersion).toBe(2)
    expect(restarted?.name).toBe('軽量（改訂）')
    expect(restarted?.form.fields.map((field) => field.fieldId)).toEqual(['note', 'extra'])
    // A failed read, a template the read no longer returns, and a template being created keep the editor as it is.
    expect(restartWeeklyReportTemplateDraft(editing, undefined)).toBe(editing)
    expect(restartWeeklyReportTemplateDraft(editing, [])).toBe(editing)
    const creating = toWeeklyReportTemplateDraft()
    expect(restartWeeklyReportTemplateDraft(creating, [published])).toBe(creating)
    expect(restartWeeklyReportTemplateDraft(undefined, [published])).toBeUndefined()
    // A retry after a failed read returns the version the draft started from, so unsaved edits stay.
    const edited = { ...editing, name: '軽量（編集中）' }
    expect(restartWeeklyReportTemplateDraft(edited, [template])).toBe(edited)
  })

  test('starts a template draft from nothing or from a published version', () => {
    expect(toWeeklyReportTemplateDraft()).toEqual({ expectedVersion: 0, name: '', form: { fields: [], autoItems: [] } })
    const template = weeklyReportTemplateFixtures[1]
    if (!template) throw new Error('fixture missing')
    const draft = toWeeklyReportTemplateDraft(template)
    expect(draft.templateId).toBe('tpl-light')
    expect(draft.expectedVersion).toBe(1)
    expect(draft.form.fields.map((field) => field.fieldId)).toEqual(['note'])
  })
})

describe('weekly report messages', () => {
  test('inserts each value once and as written', () => {
    expect(fillWeeklyReportMessage('「{name}」を v{version} で公開しました。', { name: 'Budget $& {version}', version: '4' }))
      .toBe('「Budget $& {version}」を v4 で公開しました。')
    expect(fillWeeklyReportMessage('{unknown} {name}', { name: 'A' })).toBe('{unknown} A')
  })
})

describe('Project weekly report screen', () => {
  test('shows a manager this week, next week, the template notice, and the editor', () => {
    const markup = renderPanel()
    expect(markup).toContain('今週の項目')
    expect(markup).toContain('来週からの項目')
    expect(markup).toContain('テンプレート「標準」v2 から')
    expect(markup).toContain('新しい版を取り込む')
    expect(markup).toContain('来週から使う')
    expect(markup).toContain('テンプレートから写す')
    expect(markup).toContain('必須')
  })

  test('hides the waiting version when it asks the same items', () => {
    const markup = renderPanel({
      response: { ...weeklyReportFormResponseFixture, upcoming: { ...weeklyReportCurrentFormFixture, version: 4 } },
    })
    expect(markup).not.toContain('来週からの項目')
  })

  test('shows another viewer the items without the editor', () => {
    const markup = renderPanel({ response: { ...weeklyReportFormResponseFixture, canEdit: false }, templates: undefined })
    expect(markup).toContain('気になっていること')
    expect(markup).not.toContain('来週から使う')
    expect(markup).not.toContain('項目を追加')
  })

  test('tells a Project with no decided items what its weekly report asks', () => {
    const markup = renderPanel({
      response: { ...weeklyReportFormResponseFixture, current: null, upcoming: null, canEdit: false },
    })
    expect(markup).toContain('記録から自動で入る項目だけです')
  })

  test('starts the editor from the read the draft began with, not from a later background read', () => {
    const upcoming = weeklyReportFormResponseFixture.upcoming
    if (!upcoming) throw new Error('The fixture has a waiting version.')
    const baseField: WeeklyReportFormField = { fieldId: 'base', label: '下書きの元', kind: 'short-text', required: false }
    const editorBase = { ...weeklyReportFormResponseFixture, upcoming: { ...upcoming, fields: [baseField] } }
    const markup = renderPanel({ editorBase, editorGeneration: 1 })
    expect(markup).toContain('value="下書きの元"')
  })

  test('asks for a reload after a conflict and offers one after a failed load', () => {
    expect(renderPanel({ saveState: { kind: 'conflict' } })).toContain('ほかの人が先に変更しました。読み込み直してください。')
    expect(renderPanel({ saveState: { kind: 'saved', effectiveFromWeek: '2026-12-07' } })).toContain('の週から使います')
    const failed = renderPanel({ hasLoadError: true, response: undefined })
    expect(failed).toContain('週報の項目を読み込めませんでした。')
    expect(failed).toContain('読み込み直す')
  })

  test('keeps the loaded items and the open editor when a read again fails', () => {
    const markup = renderPanel({ hasLoadError: true })
    expect(markup).toContain('週報の項目を読み込めませんでした。')
    expect(markup).toContain('data-testid="weekly-report-editor"')
    expect(markup).toContain('今週の項目')
  })

  test('lists the templates with their version and item count for an administrator', () => {
    const markup = renderTemplatesPanel({ saveState: { kind: 'published', name: '標準', version: 3 } })
    expect(markup).toContain('テンプレート')
    expect(markup).toContain('v3・項目 8 件')
    expect(markup).toContain('テンプレートを作る')
    expect(markup).toContain('「標準」を v3 で公開しました。')
  })

  test('offers a retry after a failed template read without offering a publish', () => {
    const markup = renderTemplatesPanel({ canEdit: false, hasLoadError: true, templates: undefined })
    expect(markup).toContain('週報の項目を読み込めませんでした。')
    expect(markup).toContain('読み込み直す')
    // The permission is only known from a read that succeeded, so nothing invites a publish.
    expect(markup).not.toContain('テンプレートを作る')
    expect(markup).not.toContain('テンプレートはまだありません。')
  })

  test('keeps the templates and the publish out of the section for a member who may not publish', () => {
    const markup = renderTemplatesPanel({ canEdit: false })
    expect(markup).toContain('テンプレート')
    expect(markup).not.toContain('テンプレートを作る')
    expect(markup).not.toContain('v3・項目 8 件')
  })

  test('asks a manager to read the templates again when the cached list is behind', () => {
    const stale = weeklyReportTemplateFixtures.map((template) => ({ ...template, version: 1 }))
    const markup = renderPanel({ templates: stale })
    expect(markup).toContain('テンプレートに新しい版 v3 があります。')
    expect(markup).not.toContain('新しい版を取り込む')
    expect(markup).toContain('読み込み直す')
  })
})
