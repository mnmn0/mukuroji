import {
  compareWeeklyReportTemplates,
  parseCreateWeeklyReportTemplateRequest,
  parsePublishWeeklyReportTemplateRequest,
  parseSaveProjectWeeklyReportFormRequest,
  WEEKLY_REPORT_FORM_MAX_VERSION,
  type MemberWeeklyReportFormsResponse,
  type ProjectWeeklyReportForm,
  type ProjectWeeklyReportFormResponse,
  type WeeklyReportFormContent,
  type WeeklyReportFormTemplateReference,
  type WeeklyReportTemplate,
  type WeeklyReportTemplateListResponse,
  type WeeklyReportTemplateResponse,
} from '@mukuroji/contracts'
import { ProjectDataError } from '../../directory'

/** Most Projects whose effective form is read at the same time. */
const EFFECTIVE_FORM_CONCURRENCY = 8

/** Workspace of one weekly report template request, after the route authorized it. */
export type WeeklyReportTemplateScope = {
  /** Workspace directory ID. */
  workspaceId: string
}

/** Team of one weekly report form request, after the route authorized it. */
export type WeeklyReportFormTeamScope = WeeklyReportTemplateScope & {
  /** Team whose Projects own the forms. */
  teamId: string
}

/** Project of one weekly report form request, after the route authorized it. */
export type ProjectWeeklyReportFormScope = WeeklyReportFormTeamScope & {
  /** Project whose form is read or changed. */
  projectId: string
}

/** The latest saved version of one Project's form, which guards the next write. */
export type ProjectWeeklyReportFormHead = {
  /** Version number of the latest saved form. */
  version: number
  /** First week the latest saved form applies to, as `YYYY-MM-DD`. */
  effectiveFromWeek: string
}

/** Commit-time inputs shared by every weekly report form mutation. */
export type WeeklyReportFormMutation<TCallerCheck, TAudit> = {
  /** Mutation time as an ISO timestamp. */
  now: string
  /** Server-built conditions that fail the write when the caller lost access. */
  callerAuthorization: readonly TCallerCheck[]
  /** Audit context of the request, recorded in the same transaction. */
  auditContext: TAudit
}

/** Input of one Project form save, as the persistence port receives it. */
export type SaveProjectWeeklyReportFormStoreInput<TCallerCheck, TAudit> = ProjectWeeklyReportFormScope &
  WeeklyReportFormMutation<TCallerCheck, TAudit> & {
    /** Latest version read before the change, or `null` when the Project had no form. */
    previous: ProjectWeeklyReportFormHead | null
    /** Version to store, which also becomes the Project's latest version. */
    next: ProjectWeeklyReportForm
  }

/** Input of one template creation, as the persistence port receives it. */
export type CreateWeeklyReportTemplateStoreInput<TCallerCheck, TAudit> = WeeklyReportTemplateScope &
  WeeklyReportFormMutation<TCallerCheck, TAudit> & {
    /** Template to store at version 1. */
    template: WeeklyReportTemplate
    /** Fingerprint of the creating request, so a retried request returns the same template. */
    creationFingerprint: string
  }

/** Input of one template publication, as the persistence port receives it. */
export type PublishWeeklyReportTemplateStoreInput<TCallerCheck, TAudit> = WeeklyReportTemplateScope &
  WeeklyReportFormMutation<TCallerCheck, TAudit> & {
    /** Template read before the change; its version guards the write. */
    previous: WeeklyReportTemplate
    /** Template version to store. */
    next: WeeklyReportTemplate
  }

/** Persistence port of Project weekly report forms and Workspace templates. */
export type ProjectWeeklyReportFormStore<TCallerCheck, TAudit> = {
  /**
   * Reads the latest saved version of one Project's form with a strongly consistent read.
   *
   * @param scope - Team and Project.
   * @returns The latest version, or `null` when the Project has no form.
   */
  getFormHead(scope: ProjectWeeklyReportFormScope): Promise<ProjectWeeklyReportFormHead | null>
  /**
   * Reads the version of one Project's form that applies to a week: the newest version whose
   * first week is not after it, and the highest version among those saved for that week.
   *
   * @param scope - Team and Project.
   * @param weekStart - First day of the week.
   * @returns The version in force, or `null` when no version applies yet.
   */
  getEffectiveForm(scope: ProjectWeeklyReportFormScope, weekStart: string): Promise<ProjectWeeklyReportForm | null>
  /**
   * Reads one stored version of a Project's form.
   *
   * @param scope - Team and Project.
   * @param effectiveFromWeek - First week the version applies to.
   * @param version - Version number.
   * @returns The version, or `null` when it does not exist.
   */
  getFormVersion(
    scope: ProjectWeeklyReportFormScope,
    effectiveFromWeek: string,
    version: number,
  ): Promise<ProjectWeeklyReportForm | null>
  /**
   * Adds one form version and advances the Project's latest version in one transaction.
   *
   * @param input - Save input.
   */
  saveForm(input: SaveProjectWeeklyReportFormStoreInput<TCallerCheck, TAudit>): Promise<void>
  /**
   * Reads every template of the Workspace at its latest version.
   *
   * @param workspaceId - Workspace directory ID.
   * @returns The templates in any order.
   */
  listTemplates(workspaceId: string): Promise<WeeklyReportTemplate[]>
  /**
   * Reads one template at its latest version with a strongly consistent read.
   *
   * @param workspaceId - Workspace directory ID.
   * @param templateId - Template ID.
   * @returns The template, or `null` when it does not exist.
   */
  getTemplate(workspaceId: string, templateId: string): Promise<WeeklyReportTemplate | null>
  /**
   * Stores a new template at version 1.
   *
   * @param input - Creation input.
   * @returns The stored template, or the template an earlier identical request stored.
   */
  createTemplate(input: CreateWeeklyReportTemplateStoreInput<TCallerCheck, TAudit>): Promise<WeeklyReportTemplate>
  /**
   * Replaces a template with its next version when it still has the previous version.
   *
   * @param input - Publication input.
   * @returns The stored template.
   */
  publishTemplate(input: PublishWeeklyReportTemplateStoreInput<TCallerCheck, TAudit>): Promise<WeeklyReportTemplate>
}

/**
 * Compares two sets of questions and automatic items as JSON built in a fixed order, so a
 * retried request is recognized however its fields were spelled.
 *
 * @param content - Questions and automatic items.
 * @returns A value equal for equal content.
 */
function toComparableContent(content: WeeklyReportFormContent) {
  return JSON.stringify({
    fields: content.fields.map((field) => [field.fieldId, field.label, field.kind, field.required, field.options ?? []]),
    autoItems: [...content.autoItems],
  })
}

/**
 * Tells whether two versions hold the same questions and automatic items.
 *
 * @param left - One version's content.
 * @param right - The other version's content.
 * @returns Whether both hold the same content in the same order.
 */
function sameContent(left: WeeklyReportFormContent, right: WeeklyReportFormContent) {
  return toComparableContent(left) === toComparableContent(right)
}

/**
 * Tells whether a stored template reference names the template version a request selected.
 *
 * @param stored - Reference of the stored version, when it has one.
 * @param selected - Template the request selected, when it named one.
 * @returns Whether both name the same template version, or both name none.
 */
function sameTemplateSelection(
  stored: WeeklyReportFormTemplateReference | undefined,
  selected: { templateId: string; templateVersion: number } | undefined,
) {
  if (stored === undefined || selected === undefined) return stored === undefined && selected === undefined
  return stored.templateId === selected.templateId && stored.templateVersion === selected.templateVersion
}

/**
 * Finds the template version a Project form was copied from. A waiting change wins over the
 * version in force even when it holds no template, because that is the form the manager is
 * working on and removing the template there means its updates no longer apply.
 *
 * @param current - Version in force this week, when there is one.
 * @param upcoming - Version waiting for a later week, when there is one.
 * @returns The template reference, or `undefined` when neither version came from a template.
 */
function readTemplateReference(
  current: ProjectWeeklyReportForm | null,
  upcoming: ProjectWeeklyReportForm | null,
): WeeklyReportFormTemplateReference | undefined {
  return upcoming ? upcoming.template : current?.template
}

/**
 * Reads whether the template a Project form was copied from has a newer version.
 *
 * A template that no longer exists reports nothing, so a deleted template never looks like a
 * waiting update.
 *
 * @param store - Form persistence.
 * @param scope - Workspace of the Project.
 * @param reference - Template version the form holds.
 * @returns The latest template version, or `undefined` when the form is already on it.
 */
async function readNewerTemplate<TCallerCheck, TAudit>(
  store: ProjectWeeklyReportFormStore<TCallerCheck, TAudit>,
  scope: WeeklyReportTemplateScope,
  reference: WeeklyReportFormTemplateReference | undefined,
): Promise<{ templateId: string; version: number } | undefined> {
  if (!reference) return undefined
  const template = await store.getTemplate(scope.workspaceId, reference.templateId)
  if (!template || template.version <= reference.templateVersion) return undefined
  return { templateId: template.templateId, version: template.version }
}

/**
 * Reads the version of a Project's form that waits for a later week.
 *
 * @param store - Form persistence.
 * @param scope - Team and Project.
 * @param head - Latest saved version, when the Project has one.
 * @param weekStart - First day of this week.
 * @returns The waiting version, or `null` when the latest version already applies.
 * @throws ProjectDataError 502 when the latest version is missing from storage.
 */
async function readUpcomingForm<TCallerCheck, TAudit>(
  store: ProjectWeeklyReportFormStore<TCallerCheck, TAudit>,
  scope: ProjectWeeklyReportFormScope,
  head: ProjectWeeklyReportFormHead | null,
  weekStart: string,
): Promise<ProjectWeeklyReportForm | null> {
  if (!head || head.effectiveFromWeek <= weekStart) return null
  const form = await store.getFormVersion(scope, head.effectiveFromWeek, head.version)
  if (!form) throw corruptForm()
  return form
}

/**
 * Reads a Project's weekly report form: the version in force this week, the version waiting for
 * a later week, and whether the template it was copied from has moved on.
 *
 * @param store - Form persistence.
 * @param scope - Authorized Team and Project.
 * @param weekStart - First day of the Workspace week the read happens in.
 * @param options - Whether the requesting member may change the form.
 * @returns The form response.
 */
export async function readProjectWeeklyReportFormUseCase<TCallerCheck, TAudit>(
  store: ProjectWeeklyReportFormStore<TCallerCheck, TAudit>,
  scope: ProjectWeeklyReportFormScope,
  weekStart: string,
  options: { canEdit: boolean },
): Promise<ProjectWeeklyReportFormResponse> {
  const [head, current] = await Promise.all([store.getFormHead(scope), store.getEffectiveForm(scope, weekStart)])
  const upcoming = await readUpcomingForm(store, scope, head, weekStart)
  const latestTemplate = await readNewerTemplate(store, scope, readTemplateReference(current, upcoming))
  return {
    teamId: scope.teamId,
    projectId: scope.projectId,
    weekStart,
    current,
    upcoming,
    ...(latestTemplate === undefined ? {} : { latestTemplate }),
    canEdit: options.canEdit,
  }
}

/** Save-specific inputs of {@link saveProjectWeeklyReportFormUseCase}. */
export type SaveProjectWeeklyReportFormOptions<TCallerCheck, TAudit> = WeeklyReportFormMutation<TCallerCheck, TAudit> & {
  /** First day of the Workspace week the request is made in. */
  weekStart: string
  /** First day of the next Workspace week, the earliest week the saved version applies from. */
  nextWeekStart: string
  /**
   * Reads the first day of the Workspace week at the moment it is called, so the save can check
   * just before it commits that the week it applies from has not started meanwhile.
   */
  readCurrentWeekStart: () => string
  /** Member key of the manager saving the version. */
  updatedBy: string
}

/**
 * Decides the week a save applies from: the next Workspace week, but never earlier than the
 * week of the version already waiting. A version waiting for a later week can come from an
 * earlier `weekStartDay`; the new version must apply from that week too, or the waiting version
 * would win every read from its week on although it is older.
 *
 * @param nextWeekStart - First day of the next Workspace week.
 * @param head - Latest saved version, when the Project has one.
 * @returns The week the saved version applies from, as `YYYY-MM-DD`.
 */
function effectiveWeekOfSave(nextWeekStart: string, head: ProjectWeeklyReportFormHead | null): string {
  return head && head.effectiveFromWeek > nextWeekStart ? head.effectiveFromWeek : nextWeekStart
}

/**
 * Saves a new version of a Project's weekly report form, in force from the next week.
 *
 * A change never applies to the week that is already running, so the questions a member answers
 * cannot change while they answer them. The Project's first version starts the next week too.
 * The version applies from {@link effectiveWeekOfSave}, and the save is refused when that week
 * has started by the time it commits.
 *
 * @param store - Form persistence.
 * @param scope - Authorized Team and Project.
 * @param body - Untrusted request body.
 * @param options - Week boundaries, author, mutation time, caller fences, and audit context.
 * @returns The form response holding the version this request stored.
 * @throws ProjectDataError 400 for an invalid body or an unknown template version, 409 for a
 *   stale version or a week that started during the save, and 413 when the form reached its
 *   version limit.
 */
export async function saveProjectWeeklyReportFormUseCase<TCallerCheck, TAudit>(
  store: ProjectWeeklyReportFormStore<TCallerCheck, TAudit>,
  scope: ProjectWeeklyReportFormScope,
  body: unknown,
  options: SaveProjectWeeklyReportFormOptions<TCallerCheck, TAudit>,
): Promise<ProjectWeeklyReportFormResponse> {
  const parsed = parseSaveProjectWeeklyReportFormRequest(body)
  if (!parsed.ok) throw invalidForm(parsed.message)
  const request = parsed.value
  const head = await store.getFormHead(scope)
  const currentVersion = head?.version ?? 0
  if (currentVersion !== request.expectedVersion) {
    const retried = currentVersion === request.expectedVersion + 1 && head
      ? await store.getFormVersion(scope, head.effectiveFromWeek, head.version)
      : null
    // The retried version applies from effectiveWeekOfSave(next week at that save, the version
    // before it). The version before it never applies from a later week, so a save now would
    // give the retried version's week exactly when that week is not before the next week; an
    // earlier week means the version already applies and is not what this request asks for.
    if (
      retried &&
      retried.effectiveFromWeek >= options.nextWeekStart &&
      sameContent(retried, request) &&
      sameTemplateSelection(retried.template, request.template)
    ) {
      // The same request already produced this version, and only the response was lost.
      return await buildSavedResponse(store, scope, options.weekStart, retried)
    }
    throw staleForm()
  }
  if (currentVersion >= WEEKLY_REPORT_FORM_MAX_VERSION) {
    throw new ProjectDataError(
      413,
      'WeeklyReportFormVersionLimit',
      `A Project weekly report form can hold at most ${WEEKLY_REPORT_FORM_MAX_VERSION} versions.`,
    )
  }
  const template = request.template === undefined ? undefined : await readSelectedTemplate(store, scope, request.template)
  const effectiveFromWeek = effectiveWeekOfSave(options.nextWeekStart, head)
  // The week may have turned since the request read it; a version for a week already running
  // would change the questions members are answering, so the manager saves again instead.
  if (effectiveFromWeek <= options.readCurrentWeekStart()) {
    throw new ProjectDataError(
      409,
      'WeeklyReportFormWeekChanged',
      'A new week started while the weekly report form was saved. Reload and try again.',
    )
  }
  const next: ProjectWeeklyReportForm = {
    teamId: scope.teamId,
    projectId: scope.projectId,
    version: currentVersion + 1,
    effectiveFromWeek,
    fields: request.fields,
    autoItems: request.autoItems,
    ...(template === undefined ? {} : { template }),
    updatedAt: options.now,
    updatedBy: options.updatedBy,
  }
  await store.saveForm({
    ...scope,
    now: options.now,
    callerAuthorization: options.callerAuthorization,
    auditContext: options.auditContext,
    previous: head,
    next,
  })
  return await buildSavedResponse(store, scope, options.weekStart, next)
}

/**
 * Builds the response of a save, which reports the version this request stored rather than a
 * later one saved from another window.
 *
 * @param store - Form persistence.
 * @param scope - Team and Project.
 * @param weekStart - First day of this week.
 * @param saved - Version this request stored.
 * @returns The form response.
 */
async function buildSavedResponse<TCallerCheck, TAudit>(
  store: ProjectWeeklyReportFormStore<TCallerCheck, TAudit>,
  scope: ProjectWeeklyReportFormScope,
  weekStart: string,
  saved: ProjectWeeklyReportForm,
): Promise<ProjectWeeklyReportFormResponse> {
  // The saved version applies from a later week, so it never replaces the one in force now.
  const current = await store.getEffectiveForm(scope, weekStart)
  const latestTemplate = await readNewerTemplate(store, scope, readTemplateReference(current, saved))
  return {
    teamId: scope.teamId,
    projectId: scope.projectId,
    weekStart,
    current,
    upcoming: saved,
    ...(latestTemplate === undefined ? {} : { latestTemplate }),
    canEdit: true,
  }
}

/**
 * Reads the template a save selected and builds the reference stored with the version.
 *
 * Only the version number is checked against the template, because the content stored is the
 * content the manager sent: they copy a template version and may then change it (ADR 0131). The
 * stored name is the template's name now, so a renamed template reads with its current name.
 *
 * @param store - Form persistence.
 * @param scope - Workspace of the Project.
 * @param selection - Template and version the request named.
 * @returns The reference to store.
 * @throws ProjectDataError 400 when the template or the version does not exist.
 */
async function readSelectedTemplate<TCallerCheck, TAudit>(
  store: ProjectWeeklyReportFormStore<TCallerCheck, TAudit>,
  scope: WeeklyReportTemplateScope,
  selection: { templateId: string; templateVersion: number },
): Promise<WeeklyReportFormTemplateReference> {
  const template = await store.getTemplate(scope.workspaceId, selection.templateId)
  if (!template || selection.templateVersion > template.version) {
    throw invalidForm('The weekly report template version was not found.')
  }
  return { templateId: template.templateId, templateVersion: selection.templateVersion, name: template.name }
}

/**
 * Reads the form in force for one week in each of the member's Projects.
 *
 * Projects without a form for the week are left out, so the member is only asked the questions
 * a manager decided on.
 *
 * @param store - Form persistence.
 * @param scope - Authorized Team.
 * @param projectIds - Projects of the Team the member belongs to, in Team order.
 * @param weekStart - First day of the week.
 * @returns The forms in the order the Projects were given.
 */
export async function readMemberWeeklyReportFormsUseCase<TCallerCheck, TAudit>(
  store: ProjectWeeklyReportFormStore<TCallerCheck, TAudit>,
  scope: WeeklyReportFormTeamScope,
  projectIds: readonly string[],
  weekStart: string,
): Promise<MemberWeeklyReportFormsResponse> {
  const forms: ProjectWeeklyReportForm[] = []
  for (let offset = 0; offset < projectIds.length; offset += EFFECTIVE_FORM_CONCURRENCY) {
    const batch = projectIds.slice(offset, offset + EFFECTIVE_FORM_CONCURRENCY)
    const read = await Promise.all(batch.map(async (projectId) =>
      await store.getEffectiveForm({ ...scope, projectId }, weekStart)))
    for (const form of read) if (form) forms.push(form)
  }
  return { teamId: scope.teamId, weekStart, forms }
}

/**
 * Lists the Workspace's weekly report templates by name.
 *
 * @param store - Form persistence.
 * @param scope - Authorized Workspace.
 * @param options - Whether the requesting member may create and publish templates.
 * @returns The template list response.
 */
export async function listWeeklyReportTemplatesUseCase<TCallerCheck, TAudit>(
  store: ProjectWeeklyReportFormStore<TCallerCheck, TAudit>,
  scope: WeeklyReportTemplateScope,
  options: { canEdit: boolean },
): Promise<WeeklyReportTemplateListResponse> {
  const templates = await store.listTemplates(scope.workspaceId)
  return { templates: [...templates].sort(compareWeeklyReportTemplates), canEdit: options.canEdit }
}

/** Creation-specific inputs of {@link createWeeklyReportTemplateUseCase}. */
export type CreateWeeklyReportTemplateOptions<TCallerCheck, TAudit> = WeeklyReportFormMutation<TCallerCheck, TAudit> & {
  /** Template ID the route derived from the request, so a retry finds the same template. */
  templateId: string
  /** Fingerprint of the request's content, which tells a retry from a reused key. */
  creationFingerprint: string
  /** Member key of the administrator publishing version 1. */
  publishedBy: string
}

/**
 * Creates one Workspace weekly report template at version 1.
 *
 * @param store - Form persistence.
 * @param scope - Authorized Workspace.
 * @param body - Untrusted request body.
 * @param options - Derived ID, request fingerprint, author, mutation time, fences, and audit context.
 * @returns The stored template.
 * @throws ProjectDataError 400 for an invalid body, 409 when the derived ID was used for other
 *   content, and 413 when the Workspace reached its template limit.
 */
export async function createWeeklyReportTemplateUseCase<TCallerCheck, TAudit>(
  store: ProjectWeeklyReportFormStore<TCallerCheck, TAudit>,
  scope: WeeklyReportTemplateScope,
  body: unknown,
  options: CreateWeeklyReportTemplateOptions<TCallerCheck, TAudit>,
): Promise<WeeklyReportTemplateResponse> {
  const parsed = parseCreateWeeklyReportTemplateRequest(body)
  if (!parsed.ok) throw invalidForm(parsed.message)
  const template = await store.createTemplate({
    ...scope,
    now: options.now,
    callerAuthorization: options.callerAuthorization,
    auditContext: options.auditContext,
    creationFingerprint: options.creationFingerprint,
    template: {
      templateId: options.templateId,
      name: parsed.value.name,
      version: 1,
      fields: parsed.value.fields,
      autoItems: parsed.value.autoItems,
      publishedAt: options.now,
      publishedBy: options.publishedBy,
    },
  })
  return { template }
}

/**
 * Publishes the next version of one Workspace weekly report template.
 *
 * Projects that copied an earlier version keep their own content; the new version only becomes
 * the one a manager sees as available (ADR 0131).
 *
 * @param store - Form persistence.
 * @param scope - Authorized Workspace.
 * @param templateId - Template to publish.
 * @param body - Untrusted request body.
 * @param options - Author, mutation time, caller fences, and audit context.
 * @returns The stored template at its new version.
 * @throws ProjectDataError 400 for an invalid body, 404 for an unknown template, 409 for a stale
 *   version, and 413 when the template reached its version limit.
 */
export async function publishWeeklyReportTemplateUseCase<TCallerCheck, TAudit>(
  store: ProjectWeeklyReportFormStore<TCallerCheck, TAudit>,
  scope: WeeklyReportTemplateScope,
  templateId: string,
  body: unknown,
  options: WeeklyReportFormMutation<TCallerCheck, TAudit> & { publishedBy: string },
): Promise<WeeklyReportTemplateResponse> {
  const parsed = parsePublishWeeklyReportTemplateRequest(body)
  if (!parsed.ok) throw invalidForm(parsed.message)
  const request = parsed.value
  const previous = await store.getTemplate(scope.workspaceId, templateId)
  if (!previous) {
    throw new ProjectDataError(404, 'WeeklyReportTemplateNotFound', 'The weekly report template was not found.')
  }
  if (previous.version !== request.expectedVersion) {
    if (
      previous.version === request.expectedVersion + 1 &&
      previous.name === request.name &&
      sameContent(previous, request)
    ) {
      // The same request already published this version, and only the response was lost.
      return { template: previous }
    }
    throw new ProjectDataError(
      409,
      'WeeklyReportTemplateConflict',
      'The weekly report template changed. Reload and try again.',
    )
  }
  if (previous.version >= WEEKLY_REPORT_FORM_MAX_VERSION) {
    throw new ProjectDataError(
      413,
      'WeeklyReportFormVersionLimit',
      `A weekly report template can hold at most ${WEEKLY_REPORT_FORM_MAX_VERSION} versions.`,
    )
  }
  const next: WeeklyReportTemplate = {
    templateId: previous.templateId,
    name: request.name,
    version: previous.version + 1,
    fields: request.fields,
    autoItems: request.autoItems,
    publishedAt: options.now,
    publishedBy: options.publishedBy,
  }
  return {
    template: await store.publishTemplate({
      ...scope,
      now: options.now,
      callerAuthorization: options.callerAuthorization,
      auditContext: options.auditContext,
      previous,
      next,
    }),
  }
}

/**
 * Creates the error for an invalid weekly report form request.
 *
 * @param message - Safe explanation of the problem.
 * @returns The error.
 */
export function invalidForm(message: string): ProjectDataError {
  return new ProjectDataError(400, 'InvalidWeeklyReportForm', message)
}

/**
 * Creates the error for a form changed since it was read.
 *
 * @returns The error.
 */
function staleForm() {
  return new ProjectDataError(
    409,
    'WeeklyReportFormConflict',
    'The weekly report form changed. Reload and try again.',
  )
}

/**
 * Creates the error for a malformed stored form.
 *
 * @returns The error.
 */
export function corruptForm(): ProjectDataError {
  return new ProjectDataError(502, 'WeeklyReportFormCorruptState', 'The stored weekly report form is invalid.')
}
