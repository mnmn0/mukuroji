import {
  AGENT_RUN_MAX_LEASE_MINUTES,
  AGENT_RUN_MIN_LEASE_MINUTES,
  AGENT_SETTINGS_ARTIFACT_REPOSITORIES_MAX,
  AGENT_SETTINGS_BRIEF_MAX_BYTES,
  AGENT_SETTINGS_BRIEFS_MAX_TOTAL_BYTES,
  AGENT_SETTINGS_MAX_PROJECT_BRIEFS,
  AGENT_SETTINGS_MAX_READY_STATUSES,
  AGENT_SETTINGS_MAX_RESUMABLE_STATUSES,
  isArtifactRepositoryPath,
  isWorkItemCostLimitMicroUsd,
  type AgentSettings,
  type CustomFieldType,
  type UpdateAgentSettingsRequest,
  type UpdateWorkspaceAgentDefaultsRequest,
  type WorkflowDefinition,
  type WorkspaceAgentDefaults,
  type WorkflowStatusCategory,
  type WorkItemConfiguration,
} from '@mukuroji/contracts'

/** Custom field types whose values are strings or string lists, which can hold acceptance criteria. */
const acceptanceCriteriaFieldTypes: ReadonlySet<CustomFieldType> = new Set<CustomFieldType>([
  'text',
  'select',
  'multi-select',
])

/** Editable values of the Agent settings form, kept as the operator typed them. */
export type AgentSettingsDraft = {
  /** Lease length as typed; validated before a save. */
  leaseMinutes: string
  /** Whether another instance of the same assignee may take over a stalled run. */
  allowTakeoverAfterLeaseExpiry: boolean
  /** Workflow status IDs agents may start from; empty means any backlog or unstarted status. */
  readyStatusIds: string[]
  /** Started workflow status IDs agents may resume from; empty means any started status. */
  resumableStatusIds: string[]
  /** Whether only Work Items with acceptance criteria are ready for agents. */
  requireAcceptanceCriteria: boolean
  /** Custom field that holds acceptance criteria; empty means none. */
  acceptanceCriteriaFieldId: string
  /** Whether Work Items with external text are ready only after a person checked it. */
  requireOriginReview: boolean
  /** Team brief in Markdown; blank means none. */
  brief: string
  /** Project briefs in Markdown keyed by Project ID; blank entries are not saved. */
  projectBriefs: Record<string, string>
  /** Whether failed runs are filed to Triage. */
  fileFailedRunsToTriage: boolean
  /** Whether stalled runs are filed to Triage. */
  fileStalledRunsToTriage: boolean
  /** Whether the assignee is notified of blocker and handoff reports, failed finishes, and stalls. */
  notifyAssigneeOfRunEvents: boolean
  /** Whether agents may start, resume, or take over runs. */
  acceptNewRuns: boolean
  /** Repositories whose reported pull requests are verified, one `owner/repo` per line; blank means any. */
  artifactRepositories: string
  /** AI cost limit per Work Item in USD as typed; blank means no limit. */
  workItemCostLimitUsd: string
}

/** Result of checking a draft against the limits the server enforces. */
export type AgentSettingsDraftValidation = {
  /** Whether the lease is an integer within the allowed range. */
  leaseMinutesValid: boolean
  /** UTF-8 size of the Team brief. */
  briefBytes: number
  /** Whether the Team brief exceeds the per-brief limit. */
  briefOverLimit: boolean
  /** Project IDs whose brief exceeds the per-brief limit. */
  overLimitProjectIds: string[]
  /** Number of Project briefs that would be saved. */
  projectBriefCount: number
  /** Whether more Project briefs would be saved than allowed. */
  tooManyProjectBriefs: boolean
  /** Combined UTF-8 size of every brief that would be saved. */
  totalBytes: number
  /** Whether the combined size exceeds the limit. */
  totalOverLimit: boolean
  /** Whether more ready statuses are selected than allowed. */
  tooManyReadyStatuses: boolean
  /** Whether more resumable statuses are selected than allowed. */
  tooManyResumableStatuses: boolean
  /** Lines of the repository list that are not an `owner/repo` path. */
  invalidArtifactRepositories: string[]
  /** Whether more repositories are listed than allowed. */
  tooManyArtifactRepositories: boolean
  /** Whether the AI cost limit is blank or a positive USD amount within the limit the server accepts. */
  workItemCostLimitValid: boolean
  /** Whether the draft may be saved. */
  valid: boolean
}

/** One workflow status an operator may mark as ready for agents, or as resumable by them. */
export type AgentReadyStatusOption = {
  /** Workflow status ID. */
  id: string
  /** Status name, or the ID when the status no longer exists. */
  name: string
  /** Name of the workflow that owns the status, when the Team uses several workflows. */
  workflowName?: string
  /** Whether the saved ID is no longer a status of the listed categories in the Team. */
  missing: boolean
}

/** One custom field that may hold acceptance criteria. */
export type AgentAcceptanceCriteriaFieldOption = {
  /** Custom field ID. */
  id: string
  /** Field name, or the ID when the field no longer exists. */
  name: string
  /** Whether the saved ID is no longer a string or string-list field of the Team. */
  missing: boolean
}

/** One Project that can carry its own agent brief. */
export type AgentProjectBriefTarget = {
  /** Project ID. */
  projectId: string
  /** Project name, when the Workspace directory lists the Project. */
  name?: string
}

/** Project as listed in the Workspace directory. */
export type AgentSettingsProject = {
  /** Project ID. */
  id: string
  /** Project name. */
  name: string
}

/**
 * Creates the form values for loaded settings.
 *
 * @param settings - Settings as the server returned them.
 * @returns Draft with every value of the settings.
 */
export function createAgentSettingsDraft(settings: AgentSettings): AgentSettingsDraft {
  return {
    leaseMinutes: String(settings.leaseMinutes),
    allowTakeoverAfterLeaseExpiry: settings.allowTakeoverAfterLeaseExpiry,
    readyStatusIds: [...settings.readyStatusIds],
    resumableStatusIds: [...settings.resumableStatusIds],
    requireAcceptanceCriteria: settings.requireAcceptanceCriteria,
    acceptanceCriteriaFieldId: settings.acceptanceCriteriaFieldId ?? '',
    requireOriginReview: settings.requireOriginReview,
    brief: settings.brief ?? '',
    projectBriefs: { ...settings.projectBriefs },
    fileFailedRunsToTriage: settings.fileFailedRunsToTriage,
    fileStalledRunsToTriage: settings.fileStalledRunsToTriage,
    notifyAssigneeOfRunEvents: settings.notifyAssigneeOfRunEvents,
    acceptNewRuns: settings.acceptNewRuns,
    artifactRepositories: settings.artifactRepositories.join('\n'),
    workItemCostLimitUsd: settings.workItemCostLimitMicroUsd === undefined
      ? ''
      : String(settings.workItemCostLimitMicroUsd / MICRO_USD_PER_USD),
  }
}

/** Micro USD in one US dollar. */
const MICRO_USD_PER_USD = 1_000_000

/** Result of reading the typed AI cost limit. */
type WorkItemCostLimitInput =
  | {
      /** The value is blank or a valid amount. */
      valid: true
      /** Limit in micro USD; absent when the value is blank. */
      microUsd?: number
    }
  | {
      /** The value cannot be saved. */
      valid: false
    }

/**
 * Reads the typed AI cost limit per Work Item: a positive USD amount with at most two decimals.
 *
 * @param text - Form value.
 * @returns The limit in micro USD, no limit for a blank value, or invalid.
 */
function readWorkItemCostLimitInput(text: string): WorkItemCostLimitInput {
  const trimmed = text.trim()
  if (trimmed === '') return { valid: true }
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return { valid: false }
  const microUsd = Math.round(Number(trimmed) * MICRO_USD_PER_USD)
  return isWorkItemCostLimitMicroUsd(microUsd) ? { valid: true, microUsd } : { valid: false }
}

/**
 * Reads the repository list of a draft the way the server stores it: one path per line or comma,
 * trimmed, lowercase, and without duplicates.
 *
 * @param text - Form value.
 * @returns Repository paths in their first order.
 */
export function readArtifactRepositoryLines(text: string): string[] {
  return [...new Set(text.split(/[\n,]/).map((line) => line.trim().toLowerCase()).filter((line) => line !== ''))]
}

/**
 * Measures text the way the server limits briefs.
 *
 * @param text - Text to measure.
 * @returns UTF-8 size in bytes.
 */
export function measureUtf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

/**
 * Checks a draft against the limits the server enforces, so an invalid save is never sent.
 *
 * Only the briefs the operator can see are counted; the server checks the combined limit again
 * with the briefs of Projects the operator cannot view.
 *
 * @param draft - Form values.
 * @returns Validation result with sizes for counters.
 */
export function validateAgentSettingsDraft(draft: AgentSettingsDraft): AgentSettingsDraftValidation {
  const leaseMinutes = readLeaseMinutes(draft.leaseMinutes)
  const briefBytes = measureUtf8Bytes(draft.brief)
  const savedProjectBriefs = Object.entries(draft.projectBriefs).filter(([, brief]) => !isBlank(brief))
  const overLimitProjectIds = Object.entries(draft.projectBriefs)
    .filter(([, brief]) => measureUtf8Bytes(brief) > AGENT_SETTINGS_BRIEF_MAX_BYTES)
    .map(([projectId]) => projectId)
  const totalBytes = (isBlank(draft.brief) ? 0 : briefBytes) +
    savedProjectBriefs.reduce((total, [, brief]) => total + measureUtf8Bytes(brief), 0)
  const briefOverLimit = briefBytes > AGENT_SETTINGS_BRIEF_MAX_BYTES
  const tooManyProjectBriefs = savedProjectBriefs.length > AGENT_SETTINGS_MAX_PROJECT_BRIEFS
  const totalOverLimit = totalBytes > AGENT_SETTINGS_BRIEFS_MAX_TOTAL_BYTES
  const tooManyReadyStatuses = draft.readyStatusIds.length > AGENT_SETTINGS_MAX_READY_STATUSES
  const tooManyResumableStatuses = draft.resumableStatusIds.length > AGENT_SETTINGS_MAX_RESUMABLE_STATUSES
  const leaseMinutesValid = leaseMinutes !== undefined
  const artifactRepositories = readArtifactRepositoryLines(draft.artifactRepositories)
  const invalidArtifactRepositories = artifactRepositories.filter((repository) =>
    !isArtifactRepositoryPath(repository))
  const tooManyArtifactRepositories = artifactRepositories.length > AGENT_SETTINGS_ARTIFACT_REPOSITORIES_MAX
  const workItemCostLimitValid = readWorkItemCostLimitInput(draft.workItemCostLimitUsd).valid
  return {
    leaseMinutesValid,
    briefBytes,
    briefOverLimit,
    overLimitProjectIds,
    projectBriefCount: savedProjectBriefs.length,
    tooManyProjectBriefs,
    totalBytes,
    totalOverLimit,
    tooManyReadyStatuses,
    tooManyResumableStatuses,
    invalidArtifactRepositories,
    tooManyArtifactRepositories,
    workItemCostLimitValid,
    valid: workItemCostLimitValid && leaseMinutesValid && !briefOverLimit && overLimitProjectIds.length === 0 &&
      !tooManyProjectBriefs && !totalOverLimit && !tooManyReadyStatuses && !tooManyResumableStatuses &&
      invalidArtifactRepositories.length === 0 && !tooManyArtifactRepositories,
  }
}

/**
 * Builds the full-replacement request for a draft. Blank briefs and an empty field selection are
 * omitted, which clears them on the server; a blank AI cost limit is sent as `null`, which clears it.
 *
 * @param draft - Form values; the lease and the AI cost limit must be valid.
 * @param expectedRevision - Revision the draft was edited from.
 * @returns Request body, or undefined when the lease or the AI cost limit is not valid.
 */
export function createUpdateAgentSettingsRequest(
  draft: AgentSettingsDraft,
  expectedRevision: number,
): UpdateAgentSettingsRequest | undefined {
  const leaseMinutes = readLeaseMinutes(draft.leaseMinutes)
  if (leaseMinutes === undefined) return undefined
  const costLimit = readWorkItemCostLimitInput(draft.workItemCostLimitUsd)
  if (!costLimit.valid) return undefined
  const projectBriefs = Object.fromEntries(
    Object.entries(draft.projectBriefs).filter(([, brief]) => !isBlank(brief)),
  )
  return {
    expectedRevision,
    leaseMinutes,
    allowTakeoverAfterLeaseExpiry: draft.allowTakeoverAfterLeaseExpiry,
    readyStatusIds: [...new Set(draft.readyStatusIds)],
    resumableStatusIds: [...new Set(draft.resumableStatusIds)],
    requireAcceptanceCriteria: draft.requireAcceptanceCriteria,
    ...(draft.acceptanceCriteriaFieldId === '' ? {} : { acceptanceCriteriaFieldId: draft.acceptanceCriteriaFieldId }),
    requireOriginReview: draft.requireOriginReview,
    ...(isBlank(draft.brief) ? {} : { brief: draft.brief }),
    projectBriefs,
    fileFailedRunsToTriage: draft.fileFailedRunsToTriage,
    fileStalledRunsToTriage: draft.fileStalledRunsToTriage,
    notifyAssigneeOfRunEvents: draft.notifyAssigneeOfRunEvents,
    acceptNewRuns: draft.acceptNewRuns,
    artifactRepositories: readArtifactRepositoryLines(draft.artifactRepositories),
    // A blank limit is sent as null: the server keeps the saved limit when the field is omitted.
    workItemCostLimitMicroUsd: costLimit.microUsd ?? null,
  }
}

/**
 * Returns whether a draft would save something different from the loaded settings.
 *
 * @param settings - Loaded settings.
 * @param draft - Form values.
 * @returns Whether the draft differs in a saved value.
 */
export function isAgentSettingsDraftChanged(settings: AgentSettings, draft: AgentSettingsDraft): boolean {
  return createDraftComparisonKey(draft) !== createDraftComparisonKey(createAgentSettingsDraft(settings))
}

/** Form values of the Workspace agent defaults. */
export type WorkspaceAgentDefaultsDraft = {
  /** Lease length as typed. */
  leaseMinutes: string
  /** Whether another instance of the same assignee may take over a stalled run. */
  allowTakeoverAfterLeaseExpiry: boolean
  /** Whether only Work Items with acceptance criteria are ready. */
  requireAcceptanceCriteria: boolean
  /** Default brief in Markdown; blank means none. */
  brief: string
}

/** Validation result of a Workspace agent defaults draft. */
export type WorkspaceAgentDefaultsDraftValidation = {
  /** Whether the lease is a whole number in range. */
  leaseMinutesValid: boolean
  /** UTF-8 size of the brief. */
  briefBytes: number
  /** Whether the brief exceeds the per-brief limit. */
  briefOverLimit: boolean
  /** Whether the draft can be saved. */
  valid: boolean
}

/**
 * Creates the form values for loaded Workspace agent defaults.
 *
 * @param defaults - Defaults as the server returned them.
 * @returns Draft with every value of the defaults.
 */
export function createWorkspaceAgentDefaultsDraft(defaults: WorkspaceAgentDefaults): WorkspaceAgentDefaultsDraft {
  return {
    leaseMinutes: String(defaults.leaseMinutes),
    allowTakeoverAfterLeaseExpiry: defaults.allowTakeoverAfterLeaseExpiry,
    requireAcceptanceCriteria: defaults.requireAcceptanceCriteria,
    brief: defaults.brief ?? '',
  }
}

/**
 * Checks a Workspace agent defaults draft against the limits the server enforces.
 *
 * @param draft - Form values.
 * @returns Validation result.
 */
export function validateWorkspaceAgentDefaultsDraft(
  draft: WorkspaceAgentDefaultsDraft,
): WorkspaceAgentDefaultsDraftValidation {
  const leaseMinutesValid = readLeaseMinutes(draft.leaseMinutes) !== undefined
  const briefBytes = measureUtf8Bytes(draft.brief)
  const briefOverLimit = briefBytes > AGENT_SETTINGS_BRIEF_MAX_BYTES
  return { leaseMinutesValid, briefBytes, briefOverLimit, valid: leaseMinutesValid && !briefOverLimit }
}

/**
 * Builds the full-replacement request for a Workspace agent defaults draft. A blank brief is
 * omitted, which clears it on the server.
 *
 * @param draft - Form values; the lease must be valid.
 * @param expectedRevision - Revision the draft was edited from.
 * @returns Request body, or undefined when the lease is not valid.
 */
export function createUpdateWorkspaceAgentDefaultsRequest(
  draft: WorkspaceAgentDefaultsDraft,
  expectedRevision: number,
): UpdateWorkspaceAgentDefaultsRequest | undefined {
  const leaseMinutes = readLeaseMinutes(draft.leaseMinutes)
  if (leaseMinutes === undefined) return undefined
  return {
    expectedRevision,
    leaseMinutes,
    allowTakeoverAfterLeaseExpiry: draft.allowTakeoverAfterLeaseExpiry,
    requireAcceptanceCriteria: draft.requireAcceptanceCriteria,
    ...(isBlank(draft.brief) ? {} : { brief: draft.brief }),
  }
}

/**
 * Returns whether a Workspace agent defaults draft would save something different.
 *
 * @param defaults - Loaded defaults.
 * @param draft - Form values.
 * @returns Whether the draft differs in a saved value.
 */
export function isWorkspaceAgentDefaultsDraftChanged(
  defaults: WorkspaceAgentDefaults,
  draft: WorkspaceAgentDefaultsDraft,
): boolean {
  const saved = createWorkspaceAgentDefaultsDraft(defaults)
  return draft.leaseMinutes.trim() !== saved.leaseMinutes ||
    draft.allowTakeoverAfterLeaseExpiry !== saved.allowTakeoverAfterLeaseExpiry ||
    draft.requireAcceptanceCriteria !== saved.requireAcceptanceCriteria ||
    (isBlank(draft.brief) ? '' : draft.brief) !== saved.brief
}

/**
 * Adds or removes one ready status, keeping the order of the other selections.
 *
 * @param readyStatusIds - Current selection.
 * @param statusId - Status to toggle.
 * @param selected - Whether the status should be selected.
 * @returns New selection.
 */
export function toggleAgentReadyStatus(
  readyStatusIds: readonly string[],
  statusId: string,
  selected: boolean,
): string[] {
  const others = readyStatusIds.filter((id) => id !== statusId)
  return selected ? [...others, statusId] : others
}

/**
 * Lists the backlog and unstarted statuses of every workflow of a Team, followed by saved IDs that
 * are no longer such a status, so a save never drops them silently.
 *
 * @param configuration - Team's resolved Work Item configuration, if loaded.
 * @param selectedIds - Saved or selected status IDs.
 * @returns Status options in workflow order.
 */
export function listAgentReadyStatusOptions(
  configuration: WorkItemConfiguration | undefined,
  selectedIds: readonly string[],
): AgentReadyStatusOption[] {
  return listAgentStatusOptions(configuration, selectedIds, ['backlog', 'unstarted'])
}

/**
 * Lists the started statuses of every workflow of a Team, followed by saved IDs that are no longer a
 * started status, so a save never drops them silently.
 *
 * @param configuration - Team's resolved Work Item configuration, if loaded.
 * @param selectedIds - Saved or selected status IDs.
 * @returns Status options in workflow order.
 */
export function listAgentResumableStatusOptions(
  configuration: WorkItemConfiguration | undefined,
  selectedIds: readonly string[],
): AgentReadyStatusOption[] {
  return listAgentStatusOptions(configuration, selectedIds, ['started'])
}

/**
 * Lists the statuses of the given categories in every workflow of a Team, followed by saved IDs that
 * are no longer such a status.
 *
 * @param configuration - Team's resolved Work Item configuration, if loaded.
 * @param selectedIds - Saved or selected status IDs.
 * @param categories - Status categories to list.
 * @returns Status options in workflow order.
 */
function listAgentStatusOptions(
  configuration: WorkItemConfiguration | undefined,
  selectedIds: readonly string[],
  categories: readonly WorkflowStatusCategory[],
): AgentReadyStatusOption[] {
  const workflows = configuration ? listWorkflows(configuration) : []
  const options = new Map<string, AgentReadyStatusOption>()
  for (const workflow of workflows) {
    const statuses = [...workflow.statuses]
      .filter((status) => categories.includes(status.category))
      .sort((left, right) => left.sortOrder - right.sortOrder)
    for (const status of statuses) {
      if (options.has(status.id)) continue
      options.set(status.id, {
        id: status.id,
        name: status.name,
        ...(workflows.length > 1 ? { workflowName: workflow.name } : {}),
        missing: false,
      })
    }
  }
  for (const id of selectedIds) {
    if (!options.has(id)) options.set(id, { id, name: id, missing: true })
  }
  return [...options.values()]
}

/**
 * Lists the custom fields that may hold acceptance criteria, followed by the saved field when it no
 * longer qualifies, so a save never drops it silently.
 *
 * @param configuration - Team's resolved Work Item configuration, if loaded.
 * @param selectedId - Saved or selected field ID; empty means none.
 * @returns Field options in display order.
 */
export function listAgentAcceptanceCriteriaFieldOptions(
  configuration: WorkItemConfiguration | undefined,
  selectedId: string,
): AgentAcceptanceCriteriaFieldOption[] {
  const options: AgentAcceptanceCriteriaFieldOption[] = [...(configuration?.customFields ?? [])]
    .filter((field) => acceptanceCriteriaFieldTypes.has(field.type))
    .sort((left, right) => left.sortOrder - right.sortOrder)
    .map((field) => ({ id: field.id, name: field.name, missing: false }))
  if (selectedId !== '' && !options.some((option) => option.id === selectedId)) {
    options.push({ id: selectedId, name: selectedId, missing: true })
  }
  return options
}

/**
 * Lists the Projects that can carry a brief: the Team's Projects from the Workspace directory, then
 * Projects that already have a brief but are not listed there.
 *
 * @param projects - Team's Projects from the Workspace directory.
 * @param projectBriefs - Briefs from the loaded settings.
 * @returns Brief targets in directory order.
 */
export function listAgentProjectBriefTargets(
  projects: readonly AgentSettingsProject[],
  projectBriefs: Readonly<Record<string, string>>,
): AgentProjectBriefTarget[] {
  const targets: AgentProjectBriefTarget[] = []
  const seen = new Set<string>()
  for (const project of projects) {
    if (seen.has(project.id)) continue
    seen.add(project.id)
    targets.push({ projectId: project.id, name: project.name })
  }
  for (const projectId of Object.keys(projectBriefs)) {
    if (!seen.has(projectId)) targets.push({ projectId })
  }
  return targets
}

/**
 * Reads the typed lease length.
 *
 * @param value - Lease as typed.
 * @returns Lease minutes, or undefined when it is not an integer within the allowed range.
 */
function readLeaseMinutes(value: string): number | undefined {
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const minutes = Number(trimmed)
  return Number.isSafeInteger(minutes) &&
    minutes >= AGENT_RUN_MIN_LEASE_MINUTES &&
    minutes <= AGENT_RUN_MAX_LEASE_MINUTES
    ? minutes
    : undefined
}

/**
 * Returns whether a brief has no visible content, which the server stores as no brief.
 *
 * @param text - Brief text.
 * @returns Whether the text is empty or whitespace.
 */
function isBlank(text: string): boolean {
  return text.trim() === ''
}

/**
 * Lists every workflow of a configuration once.
 *
 * @param configuration - Resolved Work Item configuration.
 * @returns The primary workflow followed by additional ones.
 */
function listWorkflows(configuration: WorkItemConfiguration): WorkflowDefinition[] {
  const workflows = [configuration.workflow, ...(configuration.workflows ?? [])]
  return workflows.filter((workflow, index) => workflows.findIndex((candidate) => candidate.id === workflow.id) === index)
}

/**
 * Reads the AI cost limit of a draft for comparison, so `1.5` and `1.50` compare equal.
 *
 * @param text - Form value.
 * @returns The limit in micro USD, null for no limit, or the trimmed text when it is not valid.
 */
function readWorkItemCostLimitComparisonValue(text: string): number | string | null {
  const input = readWorkItemCostLimitInput(text)
  if (!input.valid) return text.trim()
  return input.microUsd ?? null
}

/**
 * Builds a value that is equal for drafts that would save the same settings.
 *
 * @param draft - Form values.
 * @returns Comparison key.
 */
function createDraftComparisonKey(draft: AgentSettingsDraft): string {
  return JSON.stringify([
    draft.leaseMinutes.trim(),
    draft.allowTakeoverAfterLeaseExpiry,
    [...new Set(draft.readyStatusIds)].sort(),
    [...new Set(draft.resumableStatusIds)].sort(),
    draft.requireAcceptanceCriteria,
    draft.fileFailedRunsToTriage,
    draft.fileStalledRunsToTriage,
    draft.notifyAssigneeOfRunEvents,
    draft.acceptNewRuns,
    readArtifactRepositoryLines(draft.artifactRepositories),
    readWorkItemCostLimitComparisonValue(draft.workItemCostLimitUsd),
    draft.acceptanceCriteriaFieldId,
    draft.requireOriginReview,
    isBlank(draft.brief) ? '' : draft.brief,
    Object.entries(draft.projectBriefs)
      .filter(([, brief]) => !isBlank(brief))
      .sort(([left], [right]) => left.localeCompare(right)),
  ])
}
