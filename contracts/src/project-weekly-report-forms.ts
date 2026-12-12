import {
  isWeeklyReportDate,
  isWeeklyReportFieldKind,
  WEEKLY_REPORT_FIELD_KINDS,
  WEEKLY_REPORT_MAX_PROJECT_ANSWERS,
  type WeeklyReportAnswerValue,
  type WeeklyReportAnswerValues,
  type WeeklyReportAnsweredField,
  type WeeklyReportFieldKind,
  type WeeklyReportParseResult,
  type WeeklyReportProjectAnswers,
  type WeeklyReportSectionName,
} from './weekly-reports'

/** Kinds whose answer is picked from the question's options. */
const OPTION_FIELD_KINDS: readonly WeeklyReportFieldKind[] = ['select', 'checkbox']

/**
 * Item of a weekly report that is filled from records the Workspace already holds, so the member
 * writes nothing for it.
 */
export type WeeklyReportAutoItem =
  | 'completed-work'
  | 'started-work'
  | 'overdue-work'
  | 'upcoming-work'
  | 'recorded-time'
  | 'next-week-availability'

/** Every automatic item in the order a report shows them. */
export const WEEKLY_REPORT_AUTO_ITEMS: readonly WeeklyReportAutoItem[] = [
  'completed-work',
  'started-work',
  'overdue-work',
  'upcoming-work',
  'recorded-time',
  'next-week-availability',
]

/**
 * Weekly report section each automatic item is filled from, for the four items that list Work
 * Items; the other items are computed from recorded time and from the member's calendar.
 */
const AUTO_ITEM_SECTIONS: Readonly<Record<WeeklyReportAutoItem, WeeklyReportSectionName | undefined>> = {
  'completed-work': 'completed',
  'started-work': 'started',
  'overdue-work': 'overdue',
  'upcoming-work': 'upcoming',
  'recorded-time': undefined,
  'next-week-availability': undefined,
}

/** Most written questions one Project form or one template may hold. */
export const WEEKLY_REPORT_FORM_MAX_FIELDS = 5
/** Longest question ID. */
export const WEEKLY_REPORT_FIELD_ID_MAX_LENGTH = 64
/** Longest question label. */
export const WEEKLY_REPORT_FIELD_LABEL_MAX_LENGTH = 80
/** Most options one select or checkbox question may offer. */
export const WEEKLY_REPORT_FIELD_OPTIONS_MAX = 20
/** Longest option label. */
export const WEEKLY_REPORT_FIELD_OPTION_MAX_LENGTH = 80
/** Longest answer of a one-line text question. */
export const WEEKLY_REPORT_SHORT_TEXT_ANSWER_MAX_LENGTH = 200
/** Longest answer of a text area question, the same limit as a weekly report note. */
export const WEEKLY_REPORT_LONG_TEXT_ANSWER_MAX_LENGTH = 4_000
/** Largest absolute value a number answer may carry, so a stored answer stays short. */
export const WEEKLY_REPORT_NUMBER_ANSWER_MAX_ABSOLUTE = 1e12
/** Longest template name. */
export const WEEKLY_REPORT_TEMPLATE_NAME_MAX_LENGTH = 80
/** Longest template ID. */
export const WEEKLY_REPORT_TEMPLATE_ID_MAX_LENGTH = 64
/** Most templates one Workspace may keep. */
export const WEEKLY_REPORT_TEMPLATES_MAX = 50
/** Most versions one Project form or one template may reach; a further change answers 413. */
export const WEEKLY_REPORT_FORM_MAX_VERSION = 1_000

/** Characters a question ID may hold, so it is safe as a JSON key and as a record key segment. */
const FIELD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u
/**
 * UTC ISO 8601 timestamp, such as `2026-12-03T08:00:00.000Z`, split into date and time parts.
 * Fractions stop at milliseconds, the precision timestamps are stored and compared at.
 */
const TIMESTAMP_PATTERN = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z$/u
/** Control characters other than tab, line feed, and carriage return. */
// eslint-disable-next-line no-control-regex -- these control characters are what the check rejects.
const DISALLOWED_CONTROL_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u
/** A UTF-16 surrogate without its pair, which JSON escapes to six bytes. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

/** One written question of a weekly report. */
export type WeeklyReportFormField = {
  /** ID the answers of this question are stored under; stable while the question exists. */
  fieldId: string
  /** Question shown to the member. */
  label: string
  /** Input kind the answer must match. */
  kind: WeeklyReportFieldKind
  /** Whether the member must answer. */
  required: boolean
  /** Options of a select or checkbox question; absent for every other kind. */
  options?: string[]
}

/** The questions and automatic items one form version or one template version holds. */
export type WeeklyReportFormContent = {
  /** Written questions in display order. */
  fields: WeeklyReportFormField[]
  /** Automatic items in display order. */
  autoItems: WeeklyReportAutoItem[]
}

/** The template version a Project form was copied from. */
export type WeeklyReportFormTemplateReference = {
  /** Template the content was copied from. */
  templateId: string
  /** Template version the content was copied from. */
  templateVersion: number
  /** Template name when the content was copied, so the form names it without reading the template. */
  name: string
}

/** One version of a Project's weekly report form, effective from a week onwards. */
export type ProjectWeeklyReportForm = WeeklyReportFormContent & {
  /** Team that owns the Project. */
  teamId: string
  /** Project whose weekly reports use the form. */
  projectId: string
  /** Version number, 1 for the Project's first saved form. */
  version: number
  /** First day of the first week the version applies to, as `YYYY-MM-DD`. */
  effectiveFromWeek: string
  /** Template version the content was copied from, when a template was used. */
  template?: WeeklyReportFormTemplateReference
  /** ISO timestamp the version was saved. */
  updatedAt: string
  /** Member key of the manager who saved the version. */
  updatedBy: string
}

/** Response of the Project weekly report form read and save endpoints. */
export type ProjectWeeklyReportFormResponse = {
  /** Team that owns the Project. */
  teamId: string
  /** Project the form belongs to. */
  projectId: string
  /** First day of the Workspace week the response was read in, as `YYYY-MM-DD`. */
  weekStart: string
  /** Version in force this week, or `null` when the Project has no form for it yet. */
  current: ProjectWeeklyReportForm | null
  /** Version saved for a later week, or `null` when no change is waiting. */
  upcoming: ProjectWeeklyReportForm | null
  /**
   * Latest version of the template the form was copied from, present only when that template has
   * a newer version than the form holds.
   */
  latestTemplate?: {
    /** Template the form was copied from. */
    templateId: string
    /** Latest published version of that template. */
    version: number
  }
  /** Whether the requesting member may change the form. */
  canEdit: boolean
}

/** Request body that saves a new version of a Project's weekly report form. */
export type SaveProjectWeeklyReportFormRequest = WeeklyReportFormContent & {
  /** Latest version read before the change; 0 when the Project has no form yet. */
  expectedVersion: number
  /** Template version the content was copied from, when a template was used. */
  template?: {
    /** Template the content was copied from. */
    templateId: string
    /** Template version the content was copied from. */
    templateVersion: number
  }
}

/** One Workspace template a Project manager may copy into a Project form. */
export type WeeklyReportTemplate = WeeklyReportFormContent & {
  /** Template ID. */
  templateId: string
  /** Template name shown to managers. */
  name: string
  /** Latest published version, 1 for a template that was only created. */
  version: number
  /** ISO timestamp the latest version was published. */
  publishedAt: string
  /** Member key of the administrator who published the latest version. */
  publishedBy: string
}

/** Response of the weekly report template list endpoint. */
export type WeeklyReportTemplateListResponse = {
  /** Templates by name, each at its latest version. */
  templates: WeeklyReportTemplate[]
  /** Whether the requesting member may create and publish templates. */
  canEdit: boolean
}

/** Response of the template create and publish endpoints. */
export type WeeklyReportTemplateResponse = {
  /** The stored template at its latest version. */
  template: WeeklyReportTemplate
}

/** Request body that creates a template at version 1. */
export type CreateWeeklyReportTemplateRequest = WeeklyReportFormContent & {
  /** Template name. */
  name: string
}

/** Request body that publishes the next version of a template. */
export type PublishWeeklyReportTemplateRequest = WeeklyReportFormContent & {
  /** Version read before the change; the write fails when the template moved on. */
  expectedVersion: number
  /** Template name of the new version. */
  name: string
}

/** Response of the endpoint that lists the forms a member must fill for one week. */
export type MemberWeeklyReportFormsResponse = {
  /** Team whose Projects were read. */
  teamId: string
  /** First day of the week the forms apply to, as `YYYY-MM-DD`. */
  weekStart: string
  /** Form in force that week for each of the member's Projects, by Project order of the Team. */
  forms: ProjectWeeklyReportForm[]
}

/**
 * Returns the weekly report section an automatic item lists Work Items from.
 *
 * @param item - Automatic item.
 * @returns The section, or `undefined` for an item computed from something other than a section.
 */
export function weeklyReportAutoItemSection(item: WeeklyReportAutoItem): WeeklyReportSectionName | undefined {
  return AUTO_ITEM_SECTIONS[item]
}

/**
 * Narrows an unknown value to a plain object.
 *
 * @param value - Value to check.
 * @returns Whether the value is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Line breaks an option may not contain, since each option is one line in the editor. */
const LINE_BREAK = /[\n\r\u2028\u2029]/u

/**
 * Checks whether text holds only characters that keep its JSON size close to its length.
 *
 * @param text - Text to check.
 * @returns Whether the text may be stored.
 */
function hasStorableCharacters(text: string) {
  return !DISALLOWED_CONTROL_CHARACTER.test(text) && !LONE_SURROGATE.test(text)
}

/**
 * Checks whether a value is a real UTC timestamp in ISO 8601.
 *
 * @param value - Value to check.
 * @returns Whether the value is a valid timestamp string.
 */
function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = TIMESTAMP_PATTERN.exec(value)
  if (!match) return false
  const [, date, hours, minutes, seconds] = match
  const day = new Date(`${date}T00:00:00.000Z`)
  return !Number.isNaN(day.getTime()) &&
    day.toISOString().slice(0, 10) === date &&
    Number(hours) < 24 && Number(minutes) < 60 && Number(seconds) < 60
}

/**
 * Checks whether a value is a version number a form or template may carry.
 *
 * @param value - Value to check.
 * @returns Whether the value is an integer from 1 to {@link WEEKLY_REPORT_FORM_MAX_VERSION}.
 */
function isVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) &&
    value >= 1 && value <= WEEKLY_REPORT_FORM_MAX_VERSION
}

/**
 * Reads a required text field, trimming it.
 *
 * @param value - Raw field value.
 * @param maxLength - Longest allowed text.
 * @returns The trimmed text, or `undefined` when it is missing, empty, too long, or unstorable.
 */
function readText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text.length === 0 || text.length > maxLength || !hasStorableCharacters(text)) return undefined
  return text
}

/**
 * Checks whether a value is an automatic weekly report item.
 *
 * @param value - Value to check.
 * @returns Whether the value is a known automatic item.
 */
export function isWeeklyReportAutoItem(value: unknown): value is WeeklyReportAutoItem {
  return WEEKLY_REPORT_AUTO_ITEMS.some((item) => item === value)
}

/**
 * Validates the options of a select or checkbox question.
 *
 * @param value - Raw `options` value.
 * @param label - Question ID used in messages.
 * @returns The trimmed options in the order given, or the first problem found.
 */
function parseFieldOptions(value: unknown, label: string): WeeklyReportParseResult<string[]> {
  if (!Array.isArray(value) || value.length === 0 || value.length > WEEKLY_REPORT_FIELD_OPTIONS_MAX) {
    return {
      ok: false,
      message: `Question "${label}" must offer 1 to ${WEEKLY_REPORT_FIELD_OPTIONS_MAX} options.`,
    }
  }
  const options: string[] = []
  for (const raw of value) {
    const option = readText(raw, WEEKLY_REPORT_FIELD_OPTION_MAX_LENGTH)
    // An option is one line: the editor offers one option per line, so a line break inside an
    // option could not come back from the editor unchanged.
    if (option === undefined || LINE_BREAK.test(option)) {
      return {
        ok: false,
        message: `Each option of question "${label}" must be one line of 1 to ${WEEKLY_REPORT_FIELD_OPTION_MAX_LENGTH} characters without control characters.`,
      }
    }
    if (options.includes(option)) {
      return { ok: false, message: `Question "${label}" must not repeat an option.` }
    }
    options.push(option)
  }
  return { ok: true, value: options }
}

/**
 * Validates one untrusted written question.
 *
 * @param value - Untrusted question.
 * @returns The normalized question or the first problem found.
 */
function parseField(value: unknown): WeeklyReportParseResult<WeeklyReportFormField> {
  if (!isRecord(value)) return { ok: false, message: 'Each question must be an object.' }
  const fieldId = typeof value.fieldId === 'string' ? value.fieldId.trim() : ''
  if (fieldId.length === 0 || fieldId.length > WEEKLY_REPORT_FIELD_ID_MAX_LENGTH || !FIELD_ID_PATTERN.test(fieldId)) {
    return {
      ok: false,
      message: `Each question needs a fieldId of at most ${WEEKLY_REPORT_FIELD_ID_MAX_LENGTH} letters, digits, hyphens, and underscores.`,
    }
  }
  const label = readText(value.label, WEEKLY_REPORT_FIELD_LABEL_MAX_LENGTH)
  if (label === undefined) {
    return {
      ok: false,
      message: `Question "${fieldId}" needs a label of 1 to ${WEEKLY_REPORT_FIELD_LABEL_MAX_LENGTH} characters without control characters.`,
    }
  }
  if (!isWeeklyReportFieldKind(value.kind)) {
    return { ok: false, message: `Question "${fieldId}" needs one of these input kinds: ${WEEKLY_REPORT_FIELD_KINDS.join(', ')}.` }
  }
  if (typeof value.required !== 'boolean') {
    return { ok: false, message: `Question "${fieldId}" needs required as a boolean.` }
  }
  const takesOptions = OPTION_FIELD_KINDS.includes(value.kind)
  if (!takesOptions) {
    if (value.options !== undefined && value.options !== null) {
      return { ok: false, message: `Question "${fieldId}" is a ${value.kind} question, so it takes no options.` }
    }
    return { ok: true, value: { fieldId, label, kind: value.kind, required: value.required } }
  }
  const options = parseFieldOptions(value.options, fieldId)
  if (!options.ok) return options
  return { ok: true, value: { fieldId, label, kind: value.kind, required: value.required, options: options.value } }
}

/**
 * Validates the untrusted questions and automatic items of a form or template version.
 *
 * @param value - Untrusted object carrying `fields` and `autoItems`.
 * @returns The normalized content or the first problem found.
 */
export function parseWeeklyReportFormContent(value: unknown): WeeklyReportParseResult<WeeklyReportFormContent> {
  if (!isRecord(value)) return { ok: false, message: 'The weekly report form must be an object.' }
  const rawFields = value.fields ?? []
  if (!Array.isArray(rawFields)) return { ok: false, message: 'fields must be an array.' }
  if (rawFields.length > WEEKLY_REPORT_FORM_MAX_FIELDS) {
    return { ok: false, message: `A weekly report form may hold at most ${WEEKLY_REPORT_FORM_MAX_FIELDS} written questions.` }
  }
  const fields: WeeklyReportFormField[] = []
  for (const raw of rawFields) {
    const field = parseField(raw)
    if (!field.ok) return field
    if (fields.some((existing) => existing.fieldId === field.value.fieldId)) {
      return { ok: false, message: `Question "${field.value.fieldId}" is listed twice.` }
    }
    fields.push(field.value)
  }
  const rawAutoItems = value.autoItems ?? []
  if (!Array.isArray(rawAutoItems) || rawAutoItems.length > WEEKLY_REPORT_AUTO_ITEMS.length) {
    return { ok: false, message: 'autoItems must be an array that lists each automatic item once.' }
  }
  const autoItems: WeeklyReportAutoItem[] = []
  for (const raw of rawAutoItems) {
    if (!isWeeklyReportAutoItem(raw)) {
      return { ok: false, message: `autoItems may hold only these items: ${WEEKLY_REPORT_AUTO_ITEMS.join(', ')}.` }
    }
    if (autoItems.includes(raw)) return { ok: false, message: `Automatic item "${raw}" is listed twice.` }
    autoItems.push(raw)
  }
  return { ok: true, value: { fields, autoItems } }
}

/**
 * Validates an untrusted Project form save body.
 *
 * The content is taken as the client sends it, because a manager copies a template and may then
 * change it; only the template reference says where the content came from (ADR 0131).
 *
 * @param value - Untrusted request body.
 * @returns The normalized request or the first problem found.
 */
export function parseSaveProjectWeeklyReportFormRequest(
  value: unknown,
): WeeklyReportParseResult<SaveProjectWeeklyReportFormRequest> {
  if (!isRecord(value)) return { ok: false, message: 'The request body must be an object.' }
  const expectedVersion = value.expectedVersion
  if (
    typeof expectedVersion !== 'number' ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 0 ||
    expectedVersion > WEEKLY_REPORT_FORM_MAX_VERSION
  ) {
    return { ok: false, message: `expectedVersion must be an integer from 0 to ${WEEKLY_REPORT_FORM_MAX_VERSION}.` }
  }
  const content = parseWeeklyReportFormContent(value)
  if (!content.ok) return content
  const template = parseTemplateSelection(value.template)
  if (template === null) {
    return { ok: false, message: 'template must name a templateId and an existing templateVersion.' }
  }
  return {
    ok: true,
    value: {
      expectedVersion,
      ...content.value,
      ...(template === undefined ? {} : { template }),
    },
  }
}

/**
 * Reads the template a save body names.
 *
 * @param value - Raw `template` field.
 * @returns The selection, `undefined` when no template was used, or `null` when it is invalid.
 */
function parseTemplateSelection(
  value: unknown,
): { templateId: string; templateVersion: number } | undefined | null {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) return null
  const templateId = readText(value.templateId, WEEKLY_REPORT_TEMPLATE_ID_MAX_LENGTH)
  if (templateId === undefined || !isVersion(value.templateVersion)) return null
  return { templateId, templateVersion: value.templateVersion }
}

/**
 * Validates an untrusted template create body.
 *
 * @param value - Untrusted request body.
 * @returns The normalized request or the first problem found.
 */
export function parseCreateWeeklyReportTemplateRequest(
  value: unknown,
): WeeklyReportParseResult<CreateWeeklyReportTemplateRequest> {
  if (!isRecord(value)) return { ok: false, message: 'The request body must be an object.' }
  const name = readText(value.name, WEEKLY_REPORT_TEMPLATE_NAME_MAX_LENGTH)
  if (name === undefined) {
    return {
      ok: false,
      message: `A template needs a name of 1 to ${WEEKLY_REPORT_TEMPLATE_NAME_MAX_LENGTH} characters without control characters.`,
    }
  }
  const content = parseWeeklyReportFormContent(value)
  if (!content.ok) return content
  return { ok: true, value: { name, ...content.value } }
}

/**
 * Validates an untrusted template publish body.
 *
 * @param value - Untrusted request body.
 * @returns The normalized request or the first problem found.
 */
export function parsePublishWeeklyReportTemplateRequest(
  value: unknown,
): WeeklyReportParseResult<PublishWeeklyReportTemplateRequest> {
  if (!isRecord(value)) return { ok: false, message: 'The request body must be an object.' }
  if (!isVersion(value.expectedVersion)) {
    return { ok: false, message: `expectedVersion must be an integer from 1 to ${WEEKLY_REPORT_FORM_MAX_VERSION}.` }
  }
  const created = parseCreateWeeklyReportTemplateRequest(value)
  if (!created.ok) return created
  return { ok: true, value: { expectedVersion: value.expectedVersion, ...created.value } }
}

/**
 * Tells whether normalized content equals the content of a stored or received object, so a row
 * that normalization would change is refused instead of being silently rewritten.
 *
 * @param content - Normalized content.
 * @param value - Object the content was read from.
 * @returns Whether both hold the same questions and automatic items in the same order.
 */
function sameContent(content: WeeklyReportFormContent, value: Record<string, unknown>) {
  const rawFields: unknown = value.fields ?? []
  const rawAutoItems: unknown = value.autoItems ?? []
  if (!Array.isArray(rawFields) || rawFields.length !== content.fields.length) return false
  if (!Array.isArray(rawAutoItems) || rawAutoItems.length !== content.autoItems.length) return false
  const sameAutoItems = content.autoItems.every((item, index) => {
    const stored: unknown = rawAutoItems[index]
    return stored === item
  })
  if (!sameAutoItems) return false
  return content.fields.every((field, index) => {
    const raw: unknown = rawFields[index]
    if (!isRecord(raw)) return false
    const allowed = ['fieldId', 'label', 'kind', 'required', 'options']
    if (!Object.keys(raw).every((key) => allowed.includes(key))) return false
    if (raw.fieldId !== field.fieldId || raw.label !== field.label) return false
    if (raw.kind !== field.kind || raw.required !== field.required) return false
    const rawOptions: unknown = raw.options
    if (field.options === undefined) return rawOptions === undefined
    if (!Array.isArray(rawOptions) || rawOptions.length !== field.options.length) return false
    return field.options.every((option, optionIndex) => {
      const stored: unknown = rawOptions[optionIndex]
      return stored === option
    })
  })
}

/**
 * Validates a stored or received Project form version.
 *
 * @param value - Untrusted form, such as a stored row or an API response item.
 * @returns The form, or `undefined` when any field is malformed.
 */
export function parseProjectWeeklyReportForm(value: unknown): ProjectWeeklyReportForm | undefined {
  if (!isRecord(value)) return undefined
  const { teamId, projectId, version, effectiveFromWeek, updatedAt, updatedBy } = value
  if (typeof teamId !== 'string' || teamId.length === 0) return undefined
  if (typeof projectId !== 'string' || projectId.length === 0) return undefined
  if (!isVersion(version) || !isWeeklyReportDate(effectiveFromWeek)) return undefined
  if (!isTimestamp(updatedAt) || typeof updatedBy !== 'string' || updatedBy.length === 0) return undefined
  const content = parseWeeklyReportFormContent(value)
  if (!content.ok || !sameContent(content.value, value)) return undefined
  const template = parseTemplateReference(value.template)
  if (template === null) return undefined
  return {
    teamId,
    projectId,
    version,
    effectiveFromWeek,
    ...content.value,
    ...(template === undefined ? {} : { template }),
    updatedAt,
    updatedBy,
  }
}

/**
 * Validates the template reference of a stored or received form.
 *
 * @param value - Raw `template` field.
 * @returns The reference, `undefined` when there is none, or `null` when it is malformed.
 */
function parseTemplateReference(value: unknown): WeeklyReportFormTemplateReference | undefined | null {
  if (value === undefined) return undefined
  if (!isRecord(value)) return null
  const selection = parseTemplateSelection(value)
  if (selection === undefined || selection === null) return null
  const name = readText(value.name, WEEKLY_REPORT_TEMPLATE_NAME_MAX_LENGTH)
  if (name === undefined || name !== value.name || selection.templateId !== value.templateId) return null
  return { ...selection, name }
}

/**
 * Validates a stored or received template.
 *
 * @param value - Untrusted template, such as a stored row or an API response item.
 * @returns The template, or `undefined` when any field is malformed.
 */
export function parseWeeklyReportTemplate(value: unknown): WeeklyReportTemplate | undefined {
  if (!isRecord(value)) return undefined
  const { templateId, version, publishedAt, publishedBy } = value
  if (typeof templateId !== 'string' || templateId.length === 0 || templateId.length > WEEKLY_REPORT_TEMPLATE_ID_MAX_LENGTH) {
    return undefined
  }
  if (!isVersion(version) || !isTimestamp(publishedAt)) return undefined
  if (typeof publishedBy !== 'string' || publishedBy.length === 0) return undefined
  const name = readText(value.name, WEEKLY_REPORT_TEMPLATE_NAME_MAX_LENGTH)
  if (name === undefined || name !== value.name) return undefined
  const content = parseWeeklyReportFormContent(value)
  if (!content.ok || !sameContent(content.value, value)) return undefined
  return { templateId, name, version, ...content.value, publishedAt, publishedBy }
}

/**
 * Sorts templates by name, breaking ties by ID so the order never depends on the read order.
 *
 * @param left - One template.
 * @param right - The other template.
 * @returns The sort order.
 */
export function compareWeeklyReportTemplates(left: WeeklyReportTemplate, right: WeeklyReportTemplate): number {
  return left.name.localeCompare(right.name) || left.templateId.localeCompare(right.templateId)
}

/**
 * Tells whether an answer value counts as not answered.
 *
 * `false` and `0` are answers, so only absent values, blank text, and an empty checkbox list are
 * treated as empty.
 *
 * @param value - Raw answer value.
 * @returns Whether the question was left unanswered.
 */
function isEmptyAnswer(value: unknown) {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim().length === 0
  return Array.isArray(value) && value.length === 0
}

/**
 * Validates one answer against the question's input kind.
 *
 * @param field - Question the answer belongs to.
 * @param value - Raw answer value.
 * @returns The normalized answer or the first problem found.
 */
function parseAnswerValue(
  field: WeeklyReportFormField,
  value: unknown,
): WeeklyReportParseResult<WeeklyReportAnswerValue> {
  const invalid = (reason: string): WeeklyReportParseResult<WeeklyReportAnswerValue> =>
    ({ ok: false, message: `The answer to "${field.fieldId}" ${reason}.` })
  switch (field.kind) {
    case 'short-text':
    case 'long-text': {
      const maxLength = field.kind === 'short-text'
        ? WEEKLY_REPORT_SHORT_TEXT_ANSWER_MAX_LENGTH
        : WEEKLY_REPORT_LONG_TEXT_ANSWER_MAX_LENGTH
      const text = readText(value, maxLength)
      if (text === undefined) {
        return invalid(`must be text of at most ${maxLength} characters without control characters`)
      }
      return { ok: true, value: text }
    }
    case 'select': {
      if (typeof value !== 'string' || field.options?.includes(value) !== true) {
        return invalid('must be one of the question\'s options')
      }
      return { ok: true, value }
    }
    case 'checkbox': {
      if (!Array.isArray(value) || value.length > (field.options?.length ?? 0)) {
        return invalid('must be a list of the question\'s options')
      }
      const checked: string[] = []
      for (const raw of value) {
        if (typeof raw !== 'string' || field.options?.includes(raw) !== true) {
          return invalid('must be a list of the question\'s options')
        }
        if (checked.includes(raw)) return invalid('must not repeat an option')
        checked.push(raw)
      }
      return { ok: true, value: checked }
    }
    case 'number': {
      if (
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        Math.abs(value) > WEEKLY_REPORT_NUMBER_ANSWER_MAX_ABSOLUTE
      ) {
        return invalid(`must be a number between -${WEEKLY_REPORT_NUMBER_ANSWER_MAX_ABSOLUTE} and ${WEEKLY_REPORT_NUMBER_ANSWER_MAX_ABSOLUTE}`)
      }
      return { ok: true, value }
    }
    case 'date': {
      if (!isWeeklyReportDate(value)) return invalid('must be a YYYY-MM-DD date')
      return { ok: true, value }
    }
    case 'yes-no': {
      if (typeof value !== 'boolean') return invalid('must be true or false')
      return { ok: true, value }
    }
  }
}

/**
 * Validates untrusted answers against the questions of one form version.
 *
 * A question the member left empty is left out of the result, so a stored answer set holds only
 * what was answered; a required question must be answered. An answer whose question the version
 * does not hold is refused rather than dropped, so a client reading an older version is told to
 * reload instead of silently losing the answer.
 *
 * @param fields - Written questions of the version being answered.
 * @param values - Untrusted answers keyed by question ID.
 * @returns The normalized answers in question order, or the first problem found.
 */
export function parseWeeklyReportAnswerValues(
  fields: readonly WeeklyReportFormField[],
  values: unknown,
): WeeklyReportParseResult<WeeklyReportAnswerValues> {
  if (values !== undefined && values !== null && !isRecord(values)) {
    return { ok: false, message: 'answers must be an object keyed by question ID.' }
  }
  const raw = isRecord(values) ? values : {}
  const known = new Set(fields.map((field) => field.fieldId))
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) return { ok: false, message: `"${key}" is not a question of this weekly report form.` }
  }
  const answers: WeeklyReportAnswerValues = {}
  for (const field of fields) {
    // Only the caller's own keys are answers; `constructor` and the like are inherited, not given.
    const value = Object.hasOwn(raw, field.fieldId) ? raw[field.fieldId] : undefined
    if (isEmptyAnswer(value)) {
      if (field.required) return { ok: false, message: `"${field.fieldId}" must be answered.` }
      continue
    }
    const answer = parseAnswerValue(field, value)
    if (!answer.ok) return answer
    answers[field.fieldId] = answer.value
  }
  return { ok: true, value: answers }
}

/**
 * Reads stored or returned answers to Project questions, checking each answer against the
 * questions kept with it.
 *
 * @param value - Untrusted answers.
 * @returns The answers, or `undefined` when any part is malformed.
 */
export function readWeeklyReportProjectAnswers(value: unknown): WeeklyReportProjectAnswers[] | undefined {
  if (!Array.isArray(value) || value.length > WEEKLY_REPORT_MAX_PROJECT_ANSWERS) return undefined
  const answers: WeeklyReportProjectAnswers[] = []
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      typeof entry.projectId !== 'string' ||
      typeof entry.formVersion !== 'number' ||
      !Number.isSafeInteger(entry.formVersion) ||
      entry.formVersion < 1 ||
      !Array.isArray(entry.fields)
    ) {
      return undefined
    }
    const fields: WeeklyReportAnsweredField[] = []
    for (const field of entry.fields) {
      const read = readAnsweredField(field)
      if (!read) return undefined
      fields.push(read)
    }
    const values = parseWeeklyReportAnswerValues(fields.map((field) => ({ ...field, required: false })), entry.values)
    if (!values.ok) return undefined
    answers.push({ projectId: entry.projectId, formVersion: entry.formVersion, fields, values: values.value })
  }
  return answers
}

/**
 * Reads one question kept with submitted answers.
 *
 * @param value - Untrusted question.
 * @returns The question, or `undefined` when malformed.
 */
function readAnsweredField(value: unknown): WeeklyReportAnsweredField | undefined {
  if (!isRecord(value) || typeof value.fieldId !== 'string' || typeof value.label !== 'string' || !isWeeklyReportFieldKind(value.kind)) {
    return undefined
  }
  if (value.options === undefined) return { fieldId: value.fieldId, label: value.label, kind: value.kind }
  const options = value.options
  if (!Array.isArray(options) || !options.every((option): option is string => typeof option === 'string')) return undefined
  return { fieldId: value.fieldId, label: value.label, kind: value.kind, options: [...options] }
}
