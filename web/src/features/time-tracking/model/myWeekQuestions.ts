import {
  parseWeeklyReportAnswerValues,
  type ProjectWeeklyReportForm,
  type WeeklyReportAnswerValues,
  type WeeklyReportFormField,
  type WeeklyReportProjectAnswers,
  type WeeklyReportProjectAnswersInput,
} from '@mukuroji/contracts'

/** The questions one Team's Projects ask in a week, as read. */
export type MyWeekQuestionRead =
  | {
      /** The forms were read. */
      status: 'loaded'
      /** Form in force for each of the member's Projects that has one, in Project order. */
      forms: ProjectWeeklyReportForm[]
    }
  | {
      /** The forms could not be read. */
      status: 'failed'
      /** Failure. */
      error: unknown
    }

/** Questions of the week keyed by Team ID, for every Team that takes a weekly report. */
export type MyWeekQuestionReads = Readonly<Record<string, MyWeekQuestionRead>>

/** What an input holds for one question before it is checked: text, a picked option set, or yes and no. */
export type MyWeekAnswerInput = string | boolean | string[]

/** Answers as the member typed them, keyed by {@link answerDraftKey} and then by question ID. */
export type MyWeekAnswerDrafts = Readonly<Record<string, Readonly<Record<string, MyWeekAnswerInput>>>>

/** The answers a press of submit would send for one Project, or why they cannot be sent. */
export type MyWeekAnswerCheck =
  | {
      /** The answers pass the form's checks. */
      ok: true
      /** Answers to send; absent when nothing was answered. */
      input?: WeeklyReportProjectAnswersInput
    }
  | {
      /** An answer is missing or does not fit its question. */
      ok: false
      /** Problem, in English, from the shared contract check. */
      message: string
    }

/**
 * Builds the key one Project's answers are kept under. The key names the form version and the
 * submission count the answers were typed against, so once a manager saves new questions or the
 * Team holds a newer version, from this page or another, the typed answers give way instead of
 * filling questions they were not typed for.
 *
 * @param teamId - Team of the Project.
 * @param projectId - Project ID.
 * @param formVersion - Version of the Project's form the answers were typed for.
 * @param submissionCount - Versions the Team held when the answers were typed.
 * @returns The key.
 */
export function answerDraftKey(teamId: string, projectId: string, formVersion: number, submissionCount = 0): string {
  return `${teamId}\u0000${projectId}\u0000${formVersion}\u0000${submissionCount}`
}

/**
 * Measures the answers of one submission as the server stores them, with each answered form's
 * questions copied in, so the page can stop a report the server would refuse as too large.
 *
 * @param forms - Forms the answers were given to.
 * @param answers - Answers the submission would send.
 * @returns Size in UTF-8 bytes of the stored answers.
 */
export function measureStoredProjectAnswers(
  forms: readonly ProjectWeeklyReportForm[],
  answers: readonly WeeklyReportProjectAnswersInput[],
): number {
  const byProject = new Map(forms.map((form) => [form.projectId, form]))
  const stored = answers.map((answer) => ({
    projectId: answer.projectId,
    formVersion: answer.formVersion,
    fields: (byProject.get(answer.projectId)?.fields ?? []).map((field) => ({
      fieldId: field.fieldId,
      label: field.label,
      kind: field.kind,
      ...(field.options ? { options: [...field.options] } : {}),
    })),
    values: answer.values,
  }))
  return new TextEncoder().encode(JSON.stringify(stored)).length
}

/**
 * Turns what the inputs hold into answer values: a number question's text becomes a number, and
 * an empty text stays empty so the shared check treats it as unanswered.
 *
 * @param fields - Questions of the form.
 * @param draft - Inputs of the Project.
 * @returns Values for the shared check.
 */
function toAnswerValues(fields: readonly WeeklyReportFormField[], draft: Readonly<Record<string, MyWeekAnswerInput>>): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  for (const field of fields) {
    // A question ID such as `constructor` must not read an inherited property as an answer.
    const value = Object.hasOwn(draft, field.fieldId) ? draft[field.fieldId] : undefined
    if (value === undefined) continue
    // A number typed as text is read as a number; text that is not one fails the check.
    values[field.fieldId] = field.kind === 'number' && typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))
      ? Number(value)
      : value
  }
  return values
}

/**
 * Reads the inputs of one Project: what the member typed on this page, otherwise the answers the
 * Team holds for the same form version, so a submitted week opens with its answers.
 *
 * @param teamId - Team of the Project.
 * @param form - Form in force for the week.
 * @param drafts - Answers as typed.
 * @param stored - Answers of the Team's latest submitted version.
 * @param submissionCount - Versions the Team holds now.
 * @returns Inputs keyed by question ID.
 */
export function readMyWeekAnswerInputs(
  teamId: string,
  form: ProjectWeeklyReportForm,
  drafts: MyWeekAnswerDrafts,
  stored: readonly WeeklyReportProjectAnswers[] = [],
  submissionCount = 0,
): Readonly<Record<string, MyWeekAnswerInput>> {
  const typed = drafts[answerDraftKey(teamId, form.projectId, form.version, submissionCount)]
  if (typed) return typed
  const kept = stored.find((answers) => answers.projectId === form.projectId && answers.formVersion === form.version)
  if (!kept) return {}
  // A number shows in its text input as text.
  return Object.fromEntries(Object.entries(kept.values).map(([fieldId, value]) => [fieldId, typeof value === 'number' ? String(value) : value]))
}

/**
 * Checks one Project's answers against its form, as the server will.
 *
 * @param teamId - Team of the Project.
 * @param form - Form in force for the week.
 * @param drafts - Answers as typed.
 * @param stored - Answers of the Team's latest submitted version.
 * @param submissionCount - Versions the Team holds now.
 * @returns The answers to send, or the first problem.
 */
export function checkMyWeekAnswers(
  teamId: string,
  form: ProjectWeeklyReportForm,
  drafts: MyWeekAnswerDrafts,
  stored: readonly WeeklyReportProjectAnswers[] = [],
  submissionCount = 0,
): MyWeekAnswerCheck {
  const values = toAnswerValues(form.fields, readMyWeekAnswerInputs(teamId, form, drafts, stored, submissionCount))
  const parsed = parseWeeklyReportAnswerValues(form.fields, values)
  if (!parsed.ok) return { ok: false, message: parsed.message }
  if (Object.keys(parsed.value).length === 0) return { ok: true }
  return { ok: true, input: { projectId: form.projectId, formVersion: form.version, values: parsed.value } }
}

/**
 * Tells whether stored answers say the same as the answers a submission would send.
 *
 * @param stored - Answers the Team holds in its latest version.
 * @param sent - Answers the submission would send, already checked.
 * @returns Whether both hold the same Projects, form versions, and values.
 */
export function sameProjectAnswers(
  stored: readonly WeeklyReportProjectAnswers[],
  sent: readonly WeeklyReportProjectAnswersInput[],
): boolean {
  if (stored.length !== sent.length) return false
  const byProject = new Map(stored.map((answers) => [answers.projectId, answers]))
  return sent.every((answers) => {
    const kept = byProject.get(answers.projectId)
    return kept !== undefined && kept.formVersion === answers.formVersion && answerText(kept.values) === answerText(answers.values)
  })
}

/**
 * Writes answers as order-free text, so stored and sent answers compare by value.
 *
 * @param values - Answers keyed by question ID.
 * @returns Comparable text.
 */
function answerText(values: WeeklyReportAnswerValues | Record<string, unknown>): string {
  return JSON.stringify(Object.keys(values).sort().map((key) => [key, values[key]]))
}

/** Why one answer cannot be sent: a required question left empty, or an answer that does not fit. */
export type MyWeekAnswerProblem = 'missing' | 'invalid'

/**
 * Checks each question of one Project on its own, so the page can mark the question to fix.
 *
 * @param form - Form in force for the week.
 * @param inputs - Inputs of the Project, as {@link readMyWeekAnswerInputs} reads them.
 * @returns Problem per question ID; a question that may be sent is absent.
 */
export function readMyWeekAnswerProblems(
  form: ProjectWeeklyReportForm,
  inputs: Readonly<Record<string, MyWeekAnswerInput>>,
): Readonly<Record<string, MyWeekAnswerProblem>> {
  const problems: Record<string, MyWeekAnswerProblem> = {}
  for (const field of form.fields) {
    const parsed = parseWeeklyReportAnswerValues([field], toAnswerValues([field], inputs))
    if (parsed.ok) continue
    problems[field.fieldId] = isEmptyInput(Object.hasOwn(inputs, field.fieldId) ? inputs[field.fieldId] : undefined) ? 'missing' : 'invalid'
  }
  return problems
}

/**
 * Tells whether an input holds nothing, the way the shared check reads an unanswered question.
 *
 * @param value - Input of one question.
 * @returns Whether the question is unanswered.
 */
function isEmptyInput(value: MyWeekAnswerInput | undefined): boolean {
  if (value === undefined) return true
  if (typeof value === 'string') return value.trim() === ''
  return Array.isArray(value) && value.length === 0
}
