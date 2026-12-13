import {
  parseWeeklyReportFormContent,
  WEEKLY_REPORT_AUTO_ITEMS,
  WEEKLY_REPORT_FORM_MAX_FIELDS,
  type ProjectWeeklyReportFormResponse,
  type SaveProjectWeeklyReportFormRequest,
  type WeeklyReportAutoItem,
  type WeeklyReportFieldKind,
  type WeeklyReportFormContent,
  type WeeklyReportFormField,
  type WeeklyReportParseResult,
  type WeeklyReportTemplate,
} from '@mukuroji/contracts'

/** Kinds whose answer is picked from the item's options, so the editor offers an options box. */
const OPTION_KINDS: readonly WeeklyReportFieldKind[] = ['select', 'checkbox']

/**
 * One written item while it is being edited.
 *
 * The options stay as the manager typed them, one per line, so a blank line being typed is not
 * dropped between keystrokes; {@link toWeeklyReportFormContent} turns them into the contract shape.
 */
export type WeeklyReportFieldDraft = {
  /** Identifier the answers are stored under; kept for an item that already exists. */
  fieldId: string
  /** Item name shown to the member. */
  label: string
  /** Input kind of the answer. */
  kind: WeeklyReportFieldKind
  /** Whether the member must answer. */
  required: boolean
  /** Options as typed, one per line; read only for a select or checkbox item. */
  optionsText: string
}

/**
 * What the editor offers for the newer template version the API reports.
 *
 * The cached template list may still hold an older version than the response advertises, and
 * copying that older version would put back the items the Project already has, so the two cases
 * are told apart instead of being decided by template ID alone.
 */
export type WeeklyReportLatestTemplateNotice =
  | {
    /** The cached template holds the advertised version, so it can be copied. */
    kind: 'apply'
    /** Template at the version the editor copies. */
    template: WeeklyReportTemplate
  }
  | {
    /** The cached list is behind the advertised version, so it has to be read again first. */
    kind: 'stale'
    /** Latest published version the response advertises. */
    version: number
  }

/** The template version a draft was copied from, kept as the saved version's provenance. */
export type WeeklyReportTemplateSelection = {
  /** Template the content was copied from. */
  templateId: string
  /** Template version the content was copied from. */
  templateVersion: number
}

/** The items and the template reference a manager is about to save. */
export type WeeklyReportFormDraft = {
  /** Written items in display order. */
  fields: WeeklyReportFieldDraft[]
  /** Automatic items in display order. */
  autoItems: WeeklyReportAutoItem[]
  /** Template version the content was copied from, when a template was used. */
  template?: WeeklyReportTemplateSelection
}

/** One template while an administrator edits it. */
export type WeeklyReportTemplateDraft = {
  /** Template being published again, or `undefined` for a template being created. */
  templateId?: string
  /** Version read before the change; 0 for a template being created. */
  expectedVersion: number
  /** Template name of the version being published. */
  name: string
  /** Items of the version being published. */
  form: WeeklyReportFormDraft
}

/**
 * Tells whether an input kind takes options.
 *
 * @param kind - Input kind of an item.
 * @returns Whether the editor offers an options box for it.
 */
export function weeklyReportKindTakesOptions(kind: WeeklyReportFieldKind): boolean {
  return OPTION_KINDS.includes(kind)
}

/**
 * Creates an identifier for a new written item that the contract accepts and that stays with the
 * item across versions, so answers keep their key.
 *
 * @returns A random identifier of letters, digits, and hyphens.
 */
export function createWeeklyReportFieldId(): string {
  return `f${globalThis.crypto.randomUUID().replaceAll('-', '')}`
}

/**
 * Turns one stored item into its editable form.
 *
 * @param field - Stored written item.
 * @returns The draft item.
 */
function toFieldDraft(field: WeeklyReportFormField): WeeklyReportFieldDraft {
  return {
    fieldId: field.fieldId,
    label: field.label,
    kind: field.kind,
    required: field.required,
    optionsText: (field.options ?? []).join('\n'),
  }
}

/**
 * Turns stored content into an editable draft.
 *
 * @param content - Items of a form version or a template version.
 * @param template - Template version the content came from, when it was copied from one.
 * @returns The draft.
 */
export function toWeeklyReportFormDraft(
  content: WeeklyReportFormContent,
  template?: WeeklyReportTemplateSelection,
): WeeklyReportFormDraft {
  return {
    fields: content.fields.map(toFieldDraft),
    autoItems: [...content.autoItems],
    ...(template === undefined ? {} : { template }),
  }
}

/**
 * Creates the draft a Project with no decided items starts from.
 *
 * @returns An empty draft.
 */
export function createEmptyWeeklyReportFormDraft(): WeeklyReportFormDraft {
  return { fields: [], autoItems: [] }
}

/**
 * Picks the version a manager edits: the one already waiting for next week, else the one in force,
 * else an empty draft.
 *
 * @param response - Response of the Project form endpoint.
 * @returns The draft the editor starts from.
 */
export function toProjectWeeklyReportFormDraft(
  response: Pick<ProjectWeeklyReportFormResponse, 'current' | 'upcoming'>,
): WeeklyReportFormDraft {
  const source = response.upcoming ?? response.current
  if (!source) return createEmptyWeeklyReportFormDraft()
  return toWeeklyReportFormDraft(
    source,
    source.template === undefined
      ? undefined
      : { templateId: source.template.templateId, templateVersion: source.template.templateVersion },
  )
}

/**
 * Reads the version a save must name as `expectedVersion`.
 *
 * The server compares it with the head version of the Project, which is the version waiting for
 * next week when one exists and otherwise the version in force, so the highest of the two is sent.
 *
 * @param response - Response of the Project form endpoint, or `undefined` while it is loading.
 * @returns The head version, or 0 when the Project has no version yet.
 */
export function weeklyReportFormHeadVersion(
  response: Pick<ProjectWeeklyReportFormResponse, 'current' | 'upcoming'> | undefined,
): number {
  return Math.max(response?.upcoming?.version ?? 0, response?.current?.version ?? 0)
}

/**
 * Tells whether two versions ask the same questions, so the screen shows a change waiting for
 * next week only when it differs from the items in force.
 *
 * @param left - One version's items, or `null` when there is none.
 * @param right - The other version's items, or `null` when there is none.
 * @returns Whether both ask the same items in the same order.
 */
export function sameWeeklyReportFormItems(
  left: WeeklyReportFormContent | null,
  right: WeeklyReportFormContent | null,
): boolean {
  if (!left || !right) return left === right
  if (left.autoItems.length !== right.autoItems.length || left.fields.length !== right.fields.length) return false
  if (!left.autoItems.every((item, index) => item === right.autoItems[index])) return false
  return left.fields.every((field, index) => {
    const other = right.fields[index]
    if (!other) return false
    if (field.fieldId !== other.fieldId || field.label !== other.label) return false
    if (field.kind !== other.kind || field.required !== other.required) return false
    const options = field.options ?? []
    const otherOptions = other.options ?? []
    return options.length === otherOptions.length && options.every((option, at) => option === otherOptions[at])
  })
}

/**
 * Turns a draft into the contract shape, taking each typed option line as one option.
 *
 * @param draft - Draft being edited.
 * @returns The items as the API carries them.
 */
export function toWeeklyReportFormContent(draft: WeeklyReportFormDraft): WeeklyReportFormContent {
  return {
    fields: draft.fields.map((field) => ({
      fieldId: field.fieldId,
      label: field.label,
      kind: field.kind,
      required: field.required,
      ...(weeklyReportKindTakesOptions(field.kind) ? { options: toOptions(field.optionsText) } : {}),
    })),
    autoItems: [...draft.autoItems],
  }
}

/**
 * Splits typed option text into options, dropping blank lines.
 *
 * @param optionsText - Options as typed, one per line.
 * @returns The options in the order they were typed.
 */
function toOptions(optionsText: string): string[] {
  return optionsText.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
}

/**
 * Validates a draft with the same rules the server applies.
 *
 * @param draft - Draft being edited.
 * @returns The content to send, or the first problem to show.
 */
export function validateWeeklyReportFormDraft(
  draft: WeeklyReportFormDraft,
): WeeklyReportParseResult<WeeklyReportFormContent> {
  return parseWeeklyReportFormContent(toWeeklyReportFormContent(draft))
}

/** Why a draft cannot be saved yet, in terms the editor can show in the display locale. */
export type WeeklyReportFormDraftProblem = {
  /**
   * What is wrong: an item without a name, a choice item without options, a repeated option, an
   * item whose name or options are too long or hold characters that cannot be stored, or anything
   * else the contract refuses.
   */
  kind: 'label-missing' | 'options-missing' | 'option-repeated' | 'item-invalid' | 'other'
  /** Position of the item, counted from 1, or 0 when the problem is not tied to one item. */
  item: number
}

/**
 * Finds why a draft fails validation, so the editor shows a localized message instead of the
 * contract parser's diagnostic text.
 *
 * Each item is checked on its own with the contract parser, so the rules stay the server's; the
 * kind only chooses which message explains the failure.
 *
 * @param draft - Draft being edited.
 * @returns The first problem, or `undefined` when the draft is valid.
 */
export function findWeeklyReportFormDraftProblem(
  draft: WeeklyReportFormDraft,
): WeeklyReportFormDraftProblem | undefined {
  const content = toWeeklyReportFormContent(draft)
  if (parseWeeklyReportFormContent(content).ok) return undefined
  for (const [index, field] of content.fields.entries()) {
    if (parseWeeklyReportFormContent({ fields: [field], autoItems: [] }).ok) continue
    const item = index + 1
    if (field.label.trim().length === 0) return { kind: 'label-missing', item }
    const options = field.options
    if (options !== undefined && options.length === 0) return { kind: 'options-missing', item }
    if (options !== undefined && new Set(options).size !== options.length) {
      return { kind: 'option-repeated', item }
    }
    return { kind: 'item-invalid', item }
  }
  return { kind: 'other', item: 0 }
}

/**
 * Builds the save body of a Project form version.
 *
 * @param draft - Draft being edited.
 * @param content - Validated content of the draft.
 * @param expectedVersion - Head version read before the change.
 * @returns The request body.
 */
export function toSaveProjectWeeklyReportFormRequest(
  draft: WeeklyReportFormDraft,
  content: WeeklyReportFormContent,
  expectedVersion: number,
): SaveProjectWeeklyReportFormRequest {
  return {
    expectedVersion,
    ...content,
    ...(draft.template === undefined ? {} : { template: draft.template }),
  }
}

/**
 * Tells whether another written item fits.
 *
 * @param draft - Draft being edited.
 * @returns Whether the item limit leaves room.
 */
export function canAddWeeklyReportField(draft: WeeklyReportFormDraft): boolean {
  return draft.fields.length < WEEKLY_REPORT_FORM_MAX_FIELDS
}

/**
 * Adds an empty written item at the end, up to the item limit.
 *
 * @param draft - Draft being edited.
 * @param fieldId - Identifier of the new item.
 * @returns The draft with the item, or the same draft when the limit is reached.
 */
export function addWeeklyReportField(
  draft: WeeklyReportFormDraft,
  fieldId: string = createWeeklyReportFieldId(),
): WeeklyReportFormDraft {
  if (!canAddWeeklyReportField(draft)) return draft
  return {
    ...draft,
    fields: [...draft.fields, { fieldId, label: '', kind: 'short-text', required: false, optionsText: '' }],
  }
}

/**
 * Removes one written item.
 *
 * @param draft - Draft being edited.
 * @param fieldId - Item to remove.
 * @returns The draft without the item.
 */
export function removeWeeklyReportField(draft: WeeklyReportFormDraft, fieldId: string): WeeklyReportFormDraft {
  return { ...draft, fields: draft.fields.filter((field) => field.fieldId !== fieldId) }
}

/**
 * Moves one written item up or down one place.
 *
 * @param draft - Draft being edited.
 * @param fieldId - Item to move.
 * @param offset - -1 to move it up, 1 to move it down.
 * @returns The draft in the new order, or the same draft at either end.
 */
export function moveWeeklyReportField(
  draft: WeeklyReportFormDraft,
  fieldId: string,
  offset: -1 | 1,
): WeeklyReportFormDraft {
  const index = draft.fields.findIndex((field) => field.fieldId === fieldId)
  const target = index + offset
  if (index < 0 || target < 0 || target >= draft.fields.length) return draft
  const fields = [...draft.fields]
  const moved = fields[index]
  const replaced = fields[target]
  if (!moved || !replaced) return draft
  fields[target] = moved
  fields[index] = replaced
  return { ...draft, fields }
}

/**
 * Applies a change to one written item.
 *
 * @param draft - Draft being edited.
 * @param fieldId - Item to change.
 * @param change - Fields of the item that changed.
 * @returns The draft with the changed item.
 */
export function changeWeeklyReportField(
  draft: WeeklyReportFormDraft,
  fieldId: string,
  change: Partial<Omit<WeeklyReportFieldDraft, 'fieldId'>>,
): WeeklyReportFormDraft {
  return {
    ...draft,
    fields: draft.fields.map((field) => field.fieldId === fieldId ? { ...field, ...change } : field),
  }
}

/**
 * Turns one automatic item on or off, keeping the items in the order a report shows them.
 *
 * @param draft - Draft being edited.
 * @param item - Automatic item to toggle.
 * @returns The draft with the item added or removed.
 */
export function toggleWeeklyReportAutoItem(
  draft: WeeklyReportFormDraft,
  item: WeeklyReportAutoItem,
): WeeklyReportFormDraft {
  const chosen = new Set(draft.autoItems)
  if (chosen.has(item)) chosen.delete(item)
  else chosen.add(item)
  return { ...draft, autoItems: WEEKLY_REPORT_AUTO_ITEMS.filter((candidate) => chosen.has(candidate)) }
}

/**
 * Copies a template version into the draft and remembers where the content came from.
 *
 * The manager may change the copied items afterwards; the reference stays, because it records
 * which template version the content was taken from rather than what the content is (ADR 0131).
 *
 * @param template - Template at its latest version.
 * @returns The draft holding the template's items.
 */
export function copyWeeklyReportTemplateIntoDraft(template: WeeklyReportTemplate): WeeklyReportFormDraft {
  return toWeeklyReportFormDraft(template, { templateId: template.templateId, templateVersion: template.version })
}

/**
 * Decides what the editor offers when the response reports a newer version of the template the
 * items were copied from.
 *
 * The newer version is offered only once the cached template holds it, because the cached list is
 * read by its own request and may be older than the version the response advertises; copying that
 * older version would put the Project back to the items it already has.
 *
 * @param latestTemplate - Latest published version of the template the items came from, when the response reports one.
 * @param templates - Cached Workspace templates, or `undefined` when they are not available.
 * @returns The template to copy, the stale list to read again, or `undefined` when no newer version was reported.
 */
export function weeklyReportLatestTemplateNotice(
  latestTemplate: ProjectWeeklyReportFormResponse['latestTemplate'],
  templates: readonly WeeklyReportTemplate[] | undefined,
): WeeklyReportLatestTemplateNotice | undefined {
  if (!latestTemplate) return undefined
  const cached = templates?.find((template) => template.templateId === latestTemplate.templateId)
  if (cached && cached.version >= latestTemplate.version) return { kind: 'apply', template: cached }
  return { kind: 'stale', version: latestTemplate.version }
}

/**
 * Creates the draft of a template being created or published again.
 *
 * @param template - Template to publish again, or `undefined` to create one.
 * @returns The template draft.
 */
export function toWeeklyReportTemplateDraft(template?: WeeklyReportTemplate): WeeklyReportTemplateDraft {
  if (!template) {
    return { expectedVersion: 0, name: '', form: createEmptyWeeklyReportFormDraft() }
  }
  return {
    templateId: template.templateId,
    expectedVersion: template.version,
    name: template.name,
    form: toWeeklyReportFormDraft(template),
  }
}

/**
 * Picks the draft the template editor keeps open after the templates were read again.
 *
 * A publish that lost to another administrator leaves the draft holding the version read before
 * the change, so publishing it again would conflict again; the editor therefore restarts from the
 * version that came back. A draft of a template being created, a read that failed, a template
 * the read no longer returns, and a template still at the version the draft started from (a retry
 * after a failed read) keep what the administrator has in the editor, so unsaved changes survive.
 *
 * @param editing - Draft open in the editor, or `undefined` when none is open.
 * @param templates - Templates that came back, or `undefined` when the read failed.
 * @returns The draft to keep open.
 */
export function restartWeeklyReportTemplateDraft(
  editing: WeeklyReportTemplateDraft | undefined,
  templates: readonly WeeklyReportTemplate[] | undefined,
): WeeklyReportTemplateDraft | undefined {
  const templateId = editing?.templateId
  if (templateId === undefined) return editing
  const published = templates?.find((template) => template.templateId === templateId)
  if (published === undefined || published.version === editing?.expectedVersion) return editing
  return toWeeklyReportTemplateDraft(published)
}
