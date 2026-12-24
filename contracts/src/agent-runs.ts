import type { PublicWorkItem, UpdatePublicWorkItemRequest } from './developer-platform'
import type { WorkflowStatusCategory } from './work-item-configuration'

/** Schema version of the Agent Run contract. */
export const AGENT_RUN_SCHEMA_VERSION = 1

/** Schema version of the Team Agent settings contract. */
export const AGENT_SETTINGS_SCHEMA_VERSION = 1

/** Client runtimes that can own an Agent Run. */
export const AGENT_RUN_RUNTIMES = ['claude-code', 'codex', 'kiro', 'other'] as const

/** Client runtime that drives one coding agent instance. */
export type AgentRunRuntime = (typeof AGENT_RUN_RUNTIMES)[number]

/**
 * Reports whether a value names a client runtime.
 *
 * @param value - Untrusted value.
 * @returns Whether the value is one of {@link AGENT_RUN_RUNTIMES}.
 */
export function isAgentRunRuntime(value: unknown): value is AgentRunRuntime {
  return typeof value === 'string' && AGENT_RUN_RUNTIMES.some((runtime) => runtime === value)
}

/** Lifecycle state of an Agent Run. Stalled runs stay `active` and are derived at read time. */
export type AgentRunState = 'active' | 'finished'

/** Outcomes an agent may choose when it closes its own run. */
export const AGENT_RUN_FINISH_OUTCOMES = ['completed', 'paused', 'failed'] as const

/** Outcome an agent records when it closes its own run. */
export type AgentRunFinishOutcome = (typeof AGENT_RUN_FINISH_OUTCOMES)[number]

/** Reason an Agent Run reached the `finished` state. */
export type AgentRunOutcome = AgentRunFinishOutcome | 'released' | 'superseded'

/** Default lease length in minutes for new runs. */
export const AGENT_RUN_DEFAULT_LEASE_MINUTES = 30

/** Shortest lease length in minutes that a Team may configure. */
export const AGENT_RUN_MIN_LEASE_MINUTES = 5

/** Longest lease length in minutes that a Team may configure. */
export const AGENT_RUN_MAX_LEASE_MINUTES = 240

/** Maximum number of workflow statuses a Team may mark as ready for agents. */
export const AGENT_SETTINGS_MAX_READY_STATUSES = 50

/** Maximum number of started workflow statuses a Team may mark as resumable by agents. */
export const AGENT_SETTINGS_MAX_RESUMABLE_STATUSES = 50

/** Maximum UTF-8 size in bytes of one agent brief. */
export const AGENT_SETTINGS_BRIEF_MAX_BYTES = 16 * 1024

/** Largest AI cost limit per Work Item a Team may set, in millionths of US dollars (1,000,000 USD). */
export const AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_MAX_MICRO_USD = 1_000_000_000_000

/**
 * Step of an AI cost limit per Work Item, in millionths of US dollars (one cent). Limits are whole
 * cents so the Web form, which edits dollars with two decimals, can show any stored limit unchanged.
 */
export const AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_STEP_MICRO_USD = 10_000

/**
 * Reports whether a value is a valid AI cost limit per Work Item.
 *
 * @param value - Untrusted value.
 * @returns Whether the value is a positive whole number of cents, in millionths of US dollars,
 * no larger than {@link AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_MAX_MICRO_USD}.
 */
export function isWorkItemCostLimitMicroUsd(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 &&
    value <= AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_MAX_MICRO_USD &&
    value % AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_STEP_MICRO_USD === 0
}

/**
 * Maximum number of Projects that may carry their own agent brief. MCP builds validate agent context
 * against this count, so raising it needs an MCP API revision that older builds are told to update
 * from (ADR 0099).
 */
export const AGENT_SETTINGS_MAX_PROJECT_BRIEFS = 20

/** Maximum combined UTF-8 size in bytes of the Team brief and every Project brief. */
export const AGENT_SETTINGS_BRIEFS_MAX_TOTAL_BYTES = 128 * 1024

/** Minimum number of seconds between two explicit heartbeats for one run. */
export const AGENT_RUN_HEARTBEAT_INTERVAL_SECONDS = 10

/** Maximum length of the display name an agent reports. */
export const AGENT_RUN_AGENT_NAME_MAX_LENGTH = 64

/** Maximum length of the opaque instance identifier a client sends before hashing. */
export const AGENT_RUN_INSTANCE_ID_MAX_LENGTH = 256

/**
 * Stable reasons reported in `ApiProblem.errors[].code` when an Agent Run fence rejects a request.
 *
 * The problem `code` stays one of the generic Public API codes so that existing clients keep working.
 */
export const AGENT_RUN_PROBLEM_REASONS = [
  'agent_run_conflict',
  'agent_run_not_active',
  'agent_run_forbidden',
  'invalid_transition',
  'agent_run_takeover_disabled',
  'invalid_artifact_url',
  'not_ready',
  'not_resumable',
  'runtime_not_allowed',
  'cost_limit_exceeded',
] as const

/** Stable Agent Run fence reason carried in a problem violation code. */
export type AgentRunProblemReason = (typeof AGENT_RUN_PROBLEM_REASONS)[number]

/** One claim of a Work Item by one agent instance, from start until finish or release. */
export type AgentRun = {
  /** Agent Run contract schema version. */
  schemaVersion: typeof AGENT_RUN_SCHEMA_VERSION
  /** Server-assigned run ID, `run_` followed by a UUID. */
  runId: string
  /** Team that owns the claimed Work Item. */
  teamId: string
  /** Claimed Work Item ID within the Team. */
  workItemId: string
  /** Workspace member who was responsible for the Work Item when the run started. */
  assigneeUserId: string
  /** Client runtime that drives the agent. */
  runtime: AgentRunRuntime
  /** Display name the agent reported. */
  agentName: string
  /** Current lifecycle state. */
  state: AgentRunState
  /** Reason the run finished; present only when `state` is `finished`. */
  outcome?: AgentRunOutcome
  /** Work Item revision produced by the start transition. */
  startRevision: number
  /** Lease length fixed when the run started. */
  leaseMinutes: number
  /** UTC ISO 8601 time the run started. */
  startedAt: string
  /** UTC ISO 8601 time of the latest heartbeat or fenced mutation. */
  lastHeartbeatAt: string
  /** UTC ISO 8601 time after which an active run is reported as stalled. */
  leaseExpiresAt: string
  /** True when the run is active and its lease has expired at read time. */
  stalled: boolean
  /** UTC ISO 8601 time the run finished. */
  finishedAt?: string
  /** `agent` when the agent closed the run, otherwise the member who released it. */
  finishedBy?: string
  /** Number of structured reports saved for the run. */
  reportCount: number
}

/** Agent Run as returned to the Web application, with actions the viewer may take. */
export type AgentRunView = AgentRun & {
  /** True when the viewer may release this active run. */
  canRelease: boolean
  /**
   * Run of the same Work Item that this run resumed, when it was started by a resume. The Public API
   * `AgentRun` schema is closed, so only the Web view and the resume response carry the link.
   */
  resumedFromRunId?: string
  /**
   * Tokens and estimated cost that agent telemetry attributed to this run. Absent when no telemetry
   * arrived for the run's member and instance while it was active.
   */
  usage?: AgentRunUsage
  /**
   * Time the run spent in tools and waiting for a person, from agent telemetry. Absent when no tool,
   * prompt, or decision telemetry arrived while the run was active.
   */
  activity?: AgentRunActivity
  /** Credential and agent instance that started the run; present only for Team managers. */
  startedBy?: AgentRunStartedBy
}

/** Credential and agent instance that started a run, shown to Team managers. */
export type AgentRunStartedBy = {
  /** Credential the run was started with. */
  credentialId: string
  /** Name of the API key, when the credential is one that still exists. */
  credentialName?: string
  /** SHA-256 hash of the agent instance ID; the raw ID is never stored. */
  instanceIdHash: string
}

/** Event name of the Claude Code OpenTelemetry log record that carries one model request's usage. */
export const AGENT_TELEMETRY_API_REQUEST_EVENT = 'claude_code.api_request'

/** Resource attribute that names the MCP agent instance in OpenTelemetry exports. */
export const AGENT_TELEMETRY_INSTANCE_ATTRIBUTE = 'mukuroji.agent_instance'

/** Largest number of usage buckets one run's usage read returns before it reports `hasMore`. */
export const AGENT_RUN_USAGE_MAX_BUCKETS_PER_RUN = 2_000

/**
 * Token and estimated cost totals that agent telemetry attributed to one Agent Run, or to the runs
 * of one Work Item. Telemetry is attributed by time: a minute of usage belongs to the run that the
 * same member and agent instance had active at the start of that minute.
 */
export type AgentRunUsage = {
  /** Uncached input tokens. */
  inputTokens: number
  /** Output tokens. */
  outputTokens: number
  /** Input tokens read from the prompt cache. */
  cacheReadTokens: number
  /** Input tokens written to the prompt cache. */
  cacheCreationTokens: number
  /** Model requests the totals cover. */
  requestCount: number
  /**
   * Estimated cost in millionths of US dollars, as the agent runtime estimated it. Only viewers who may
   * see the run's cost receive it (ADR 0111): Workspace administrators, managers of the Team or of the
   * Work Item's Project, and the member whose agent ran.
   */
  estimatedCostMicroUsd?: number
  /** Models that served the requests, sorted. */
  models: string[]
  /**
   * Milliseconds the model requests took, as the runtime measured each request (`duration_ms`). 0
   * when the runtime sent no request duration.
   */
  aiDurationMs: number
  /**
   * Totals per model, counted per model request rather than per run, because the main agent and its
   * sub-agents can use different models within one run. Sorted by model name.
   */
  byModel: AgentModelUsage[]
  /** True when more usage existed than one read returns, so the totals are a lower bound. */
  hasMore: boolean
}

/** Tokens, estimated cost, and request time of one model within an {@link AgentRunUsage}. */
export type AgentModelUsage = {
  /** Model that served the requests. */
  model: string
  /** Uncached input tokens. */
  inputTokens: number
  /** Output tokens. */
  outputTokens: number
  /** Input tokens read from the prompt cache. */
  cacheReadTokens: number
  /** Input tokens written to the prompt cache. */
  cacheCreationTokens: number
  /** Model requests the totals cover. */
  requestCount: number
  /** Milliseconds the model requests took. */
  aiDurationMs: number
  /**
   * Estimated cost in millionths of US dollars; present under the same rule as
   * {@link AgentRunUsage.estimatedCostMicroUsd} (ADR 0111).
   */
  estimatedCostMicroUsd?: number
}

/** Event name of the Claude Code OpenTelemetry log record of one finished tool call. */
export const AGENT_TELEMETRY_TOOL_RESULT_EVENT = 'claude_code.tool_result'

/** Event name of the Claude Code OpenTelemetry log record of one tool permission decision. */
export const AGENT_TELEMETRY_TOOL_DECISION_EVENT = 'claude_code.tool_decision'

/** Event name of the Claude Code OpenTelemetry log record of one prompt a person sent. */
export const AGENT_TELEMETRY_USER_PROMPT_EVENT = 'claude_code.user_prompt'

/** Kinds of tool an agent called: a runtime built-in tool, an MCP server tool, or a skill. */
export const AGENT_TOOL_KINDS = ['builtin', 'mcp', 'skill'] as const

/** Kind of tool an agent called. */
export type AgentToolKind = (typeof AGENT_TOOL_KINDS)[number]

/**
 * Longest gap, in milliseconds, that counts as a person's wait. A longer gap before a prompt or an
 * approval means the session was left alone, so it counts neither as waiting nor as agent work.
 */
export const AGENT_ACTIVITY_MAX_WAIT_MS = 2 * 60 * 60 * 1_000

/** Largest number of tools one {@link AgentRunActivity} lists, longest total time first. */
export const AGENT_RUN_ACTIVITY_MAX_TOOLS = 30

/** Time spent in one tool within an {@link AgentRunActivity}. */
export type AgentToolActivity = {
  /** Kind of tool. */
  kind: AgentToolKind
  /**
   * Tool name: the runtime tool name such as `Bash`, `<server>/<tool>` for an MCP tool, or the skill
   * name. MCP server and skill names arrive only when the agent sends tool details.
   */
  name: string
  /** Finished calls. */
  count: number
  /** Milliseconds the calls ran, without the time spent waiting for permission. */
  durationMs: number
  /** Calls that finished with an error. */
  failureCount: number
}

/** Estimated time a person kept the agent waiting, of one kind. */
export type AgentWaitActivity = {
  /** Waits counted. */
  count: number
  /** Milliseconds the waits lasted, each at most {@link AGENT_ACTIVITY_MAX_WAIT_MS}. */
  durationMs: number
}

/**
 * Where the time of an Agent Run went, from the same telemetry as {@link AgentRunUsage} (ADR 0117):
 * time in tools, and the estimated time a person kept the agent waiting. Model request time is in
 * {@link AgentRunUsage.aiDurationMs}.
 */
export type AgentRunActivity = {
  /** Finished tool calls. */
  toolCount: number
  /** Milliseconds all tool calls ran. */
  toolDurationMs: number
  /** Tool calls that finished with an error. */
  toolFailureCount: number
  /** Tools, longest total time first, at most {@link AGENT_RUN_ACTIVITY_MAX_TOOLS}. */
  tools: AgentToolActivity[]
  /**
   * Waits for a person to approve or reject a tool call: from the agent's previous event to the
   * decision, for decisions a person made.
   */
  approvalWait: AgentWaitActivity
  /**
   * Waits for a person's next prompt: from the agent's last event to the prompt that followed it in
   * the same session.
   */
  promptWait: AgentWaitActivity
  /** True when more activity existed than one read returns, so the totals are a lower bound. */
  hasMore: boolean
}

/** Request body that claims a Work Item and moves it to a started status. */
export type StartAgentRunRequest = {
  /** Work Item revision the agent read before deciding to start. */
  expectedRevision: number
  /** Started-category workflow status the Work Item moves to. */
  workflowStatusId: string
  /** Client runtime that drives the agent. */
  runtime: AgentRunRuntime
  /** Display name of the agent. Letters and digits in any script, spaces, `.`, `_`, or `-`, without surrounding spaces. */
  agentName: string
  /** Opaque, stable identifier of the agent instance; the server stores only its hash. It has no surrounding whitespace or control characters. */
  instanceId: string
  /**
   * Creation time (UTC ISO 8601) of the Work Item the agent was handed. Given together with
   * `expectedKey`, the start is refused with `409 WorkItemRevisionConflict` unless the Work Item
   * under this ID is still that one, so a Work Item deleted and created again under the same ID is
   * never started for it. Both are omitted when the caller does not bind the start to a Work Item.
   */
  expectedCreatedAt?: string
  /**
   * Key (`ABC-123`) of the Work Item the agent was handed, or `null` for a Work Item without one.
   * Keys are never reused, so it tells apart a Work Item created again at the same time.
   */
  expectedKey?: string | null
}

/** Response of a successful Agent Run start. */
export type StartAgentRunResponse = {
  /** Newly started run. */
  run: AgentRun
  /** Work Item after the start transition, in the Public API projection. */
  workItem: PublicWorkItem
}

/**
 * Request body that resumes a `started` Work Item without an active run: the caller, who must be its
 * assignee, starts a new run on it. The Work Item status does not change; move it afterwards with
 * the new run's fence when needed.
 */
export type ResumeAgentRunRequest = {
  /** Work Item revision the agent read before deciding to resume. */
  expectedRevision: number
  /** Client runtime that drives the agent. */
  runtime: AgentRunRuntime
  /** Display name of the agent. Letters and digits in any script, spaces, `.`, `_`, or `-`, without surrounding spaces. */
  agentName: string
  /** Opaque, stable identifier of the agent instance; the server stores only its hash. It has no surrounding whitespace or control characters. */
  instanceId: string
  /**
   * Run the agent expects to resume from, such as the `resumedFromRun` that next-task selection offered.
   * The resume is refused with a conflict when the Work Item's newest run is another run.
   */
  expectedPreviousRunId?: string
}

/** Response of a successful resume. */
export type ResumeAgentRunResponse = {
  /** Newly started run. */
  run: AgentRun
  /** Newest earlier run of the Work Item, which the new run resumes; absent when it never had one. */
  resumedFromRun?: AgentRun
}

/** Request body that takes over a stalled run of another instance of the same assignee. */
export type TakeOverAgentRunRequest = {
  /** Client runtime that drives the agent taking over. */
  runtime: AgentRunRuntime
  /** Display name of the agent taking over. Letters and digits in any script, spaces, `.`, `_`, or `-`, without surrounding spaces. */
  agentName: string
  /** Opaque, stable identifier of the instance taking over; the server stores only its hash. It has no surrounding whitespace or control characters. */
  instanceId: string
}

/** Response of a successful take over. */
export type TakeOverAgentRunResponse = {
  /** New run of the instance that took over. */
  run: AgentRun
  /** Stalled run, now finished as `superseded`. */
  supersededRun: AgentRun
}

/** Request body that extends the lease of an agent's own run. */
export type HeartbeatAgentRunRequest = {
  /** Instance identifier sent when the run started; other instances cannot extend the lease. It has no surrounding whitespace or control characters. */
  instanceId: string
}

/** Request body that closes an agent's own run. */
export type FinishAgentRunRequest = {
  /** Reason the agent is closing the run. */
  outcome: AgentRunFinishOutcome
  /** Instance identifier sent when the run started; other instances cannot close the run. It has no surrounding whitespace or control characters. */
  instanceId: string
}

/** Optional Agent Run fence attached to Work Item mutations made by an agent. */
export type AgentRunMutationFence = {
  /** Active run of the caller for the mutated Work Item. */
  agentRunId?: string
  /** Opaque instance identifier of the caller; the server compares only its hash. It has no surrounding whitespace or control characters. */
  agentInstanceId?: string
}

/** Public Work Item patch that an agent sends together with its run fence. */
export type AgentFencedWorkItemUpdateRequest = UpdatePublicWorkItemRequest & AgentRunMutationFence

/** Public comment body that an agent sends together with its run fence. */
export type AgentFencedCommentRequest = AgentRunMutationFence & {
  /** Comment text. */
  body: string
}

/** Kinds of structured report an agent records; `progress` is the default. */
export const AGENT_RUN_REPORT_KINDS = ['progress', 'blocker', 'verification', 'artifact', 'handoff'] as const

/** Kind of a structured report; `blocker` and `handoff` ask a person to decide. */
export type AgentRunReportKind = (typeof AGENT_RUN_REPORT_KINDS)[number]

/** Results an agent records for one verification command. */
export const AGENT_RUN_VERIFICATION_STATUSES = ['passed', 'failed', 'skipped'] as const

/** Result of one verification command. */
export type AgentRunVerificationStatus = (typeof AGENT_RUN_VERIFICATION_STATUSES)[number]

/** Kinds of artifact link an agent records. */
export const AGENT_RUN_ARTIFACT_TYPES = ['pull-request', 'branch', 'commit', 'url'] as const

/** Kind of one artifact link. */
export type AgentRunArtifactType = (typeof AGENT_RUN_ARTIFACT_TYPES)[number]

/** Maximum length of a report message, which becomes the comment body after the agent label. */
export const AGENT_RUN_REPORT_MESSAGE_MAX_LENGTH = 3_900

/** Maximum number of verifications, and separately of artifacts, in one report. */
export const AGENT_RUN_REPORT_MAX_ITEMS = 20

/** Maximum length of a verification command and of its summary. */
export const AGENT_RUN_VERIFICATION_TEXT_MAX_LENGTH = 512

/** Maximum length of an artifact label. */
export const AGENT_RUN_ARTIFACT_LABEL_MAX_LENGTH = 128

/** Maximum length of an artifact URL. */
export const AGENT_RUN_ARTIFACT_URL_MAX_LENGTH = 2_048

/**
 * Pattern of an artifact URL the report endpoint accepts: lowercase `https://` and a host, with no
 * userinfo, backslash, whitespace, control character, or query, and no `?` or `=` in the fragment.
 * The endpoint also requires the URL to parse with a host.
 */
export const AGENT_RUN_ARTIFACT_URL_PATTERN: string = '^https://[^/?#@\\\\\\s\\x00-\\x1F\\x7F]+(/[^?#\\\\\\s\\x00-\\x1F\\x7F]*)?(#[^?=\\\\\\s\\x00-\\x1F\\x7F]*)?$'

/**
 * Checks whether a value is an artifact URL the report endpoint accepts. Beyond
 * {@link AGENT_RUN_ARTIFACT_URL_PATTERN}, the URL must parse with an https scheme and a host, so a
 * client can reject an out-of-range port or a malformed host before sending the report.
 *
 * @param value - Candidate URL.
 * @returns True when the endpoint accepts the URL as sent.
 */
export function isAgentRunArtifactUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > AGENT_RUN_ARTIFACT_URL_MAX_LENGTH) return false
  if (!new RegExp(AGENT_RUN_ARTIFACT_URL_PATTERN).test(value)) return false
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  return parsed.protocol === 'https:' && parsed.hostname !== '' && parsed.username === '' && parsed.password === ''
}

/**
 * Pattern of one-line report text (a verification command or summary, or an artifact label): no
 * line break or control character other than a tab, and not only whitespace.
 */
export const AGENT_RUN_REPORT_LINE_PATTERN: string = '^(?=[\\s\\S]*[^\\s\\x00-\\x1F\\x7F])[^\\x00-\\x08\\x0A-\\x1F\\x7F]*$'

/**
 * Pattern of a report message: line breaks and tabs are allowed, other control characters are not,
 * and it must not be only whitespace.
 */
export const AGENT_RUN_REPORT_MESSAGE_PATTERN: string = '^(?=[\\s\\S]*[^\\s\\x00-\\x1F\\x7F])[^\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]*$'

/** One verification command and its result, as the agent reported it. */
export type AgentRunVerification = {
  /** Command the agent ran, such as `bun run server:test`. */
  command: string
  /** Result the agent observed. */
  status: AgentRunVerificationStatus
  /** Optional short result summary. */
  summary?: string
}

/** One artifact link the agent reported. The server stores it without fetching or resolving it. */
export type AgentRunArtifact = {
  /** Kind of artifact. */
  type: AgentRunArtifactType
  /** HTTPS URL with a host, without userinfo, whitespace, a query, or `=` in its fragment. */
  url: string
  /** Optional display label. */
  label?: string
}

/** Structured report saved with the comment an agent posted for its run. */
export type AgentRunReport = {
  /** Agent Run contract schema version. */
  schemaVersion: typeof AGENT_RUN_SCHEMA_VERSION
  /** Run the report belongs to. */
  runId: string
  /** Team that owns the Work Item. */
  teamId: string
  /** Work Item the run claims. */
  workItemId: string
  /** Server-assigned position of the report within its run, starting at 1. */
  sequence: number
  /** Kind of report. */
  kind: AgentRunReportKind
  /** Comment saved with the report; its body carries the message. */
  commentId: string
  /** Verification results, in the order the agent reported them. */
  verifications: AgentRunVerification[]
  /** Artifact links, in the order the agent reported them. */
  artifacts: AgentRunArtifact[]
  /** Number of files the agent reported as changed. */
  changedFileCount?: number
  /** UTC ISO 8601 time the report was saved. */
  createdAt: string
  /** A person's answer to a `blocker` or `handoff` report; absent until someone answers. */
  answer?: AgentRunReportAnswer
}

/** Report kinds that ask a person to decide, and that a person can answer. */
export const AGENT_RUN_QUESTION_REPORT_KINDS = ['blocker', 'handoff'] as const satisfies readonly AgentRunReportKind[]

/** Longest answer to a report that a person can send, in characters. */
export const AGENT_RUN_REPORT_ANSWER_MAX_LENGTH = 10_000

/**
 * Longest answer a report read returns, in characters. An answer is read as its Work Item comment now
 * stands, and an edited comment may be as long as any comment.
 */
export const AGENT_RUN_REPORT_ANSWER_READ_MAX_LENGTH = 20_000

/** A person's recorded answer to a `blocker` or `handoff` report. */
export type AgentRunReportAnswer = {
  /** Answer text as Markdown, as its comment now stands; at most {@link AGENT_RUN_REPORT_ANSWER_READ_MAX_LENGTH} characters. */
  body: string
  /** Workspace member who answered. */
  answeredBy: string
  /** UTC ISO 8601 time of the answer. */
  answeredAt: string
  /** Work Item comment that carries the answer in the discussion. */
  commentId: string
}

/** Request body that records a person's answer to a `blocker` or `handoff` report. */
export type AnswerAgentRunReportRequest = {
  /** Answer text as Markdown, 1 to {@link AGENT_RUN_REPORT_ANSWER_MAX_LENGTH} characters. */
  body: string
}

/** Response of a recorded answer. */
export type AnswerAgentRunReportResponse = {
  /** The answered report. */
  report: AgentRunReport
}

/** Most questions one Work Item question list returns. */
export const AGENT_RUN_QUESTIONS_MAX_ITEMS = 20

/** One page of a Work Item's `blocker` and `handoff` reports, newest first, with their answers. */
export type WorkItemAgentRunQuestionsResponse = {
  /** Questions, newest first. */
  items: AgentRunReport[]
  /** True when older questions may exist; follow `nextCursor` to read them, even when `items` is empty. */
  hasMore: boolean
  /** Opaque cursor of the next page, present exactly when `hasMore` is true. */
  nextCursor?: string
}

/** Request body that saves a structured report and its comment for an agent's own run. */
export type ReportAgentRunRequest = {
  /** Instance identifier sent when the run started; other instances cannot report on the run. It has no surrounding whitespace or control characters. */
  instanceId: string
  /** Kind of report; `progress` when omitted. */
  kind?: AgentRunReportKind
  /** Comment text, saved after the run's agent label. */
  message: string
  /** Verification results. */
  verifications?: AgentRunVerification[]
  /** Artifact links. */
  artifacts?: AgentRunArtifact[]
  /** Number of changed files. */
  changedFileCount?: number
}

/** Comment saved with a structured report, in the Public API comment projection. */
export type AgentRunReportComment = {
  /** Comment ID. */
  id: string
  /** Member the comment is attributed to. */
  actorUserId: string
  /** Comment body, starting with the run's agent label. */
  body: string
  /** UTC ISO 8601 creation time. */
  createdAt: string
}

/** Response of a saved structured report. */
export type ReportAgentRunResponse = {
  /** Saved report. */
  report: AgentRunReport
  /** Comment saved with the report. */
  comment: AgentRunReportComment
  /** Run after the report, with its renewed lease. */
  run: AgentRun
}

/** Structured reports of one Work Item for the Web application. */
export type WorkItemAgentRunReportsResponse = {
  /** Reports, newest first. */
  items: AgentRunReport[]
  /** Whether older reports exist beyond the returned ones. */
  hasMore: boolean
}

/** Team configuration that controls how agents claim work. */
export type AgentSettings = {
  /** Agent settings contract schema version. */
  schemaVersion: typeof AGENT_SETTINGS_SCHEMA_VERSION
  /** Team the settings belong to. */
  teamId: string
  /** Optimistic concurrency revision; `0` means the defaults have never been saved. */
  revision: number
  /** Lease length in minutes for new runs. */
  leaseMinutes: number
  /**
   * Whether agents may start, resume, or take over runs. While false, those calls fail with
   * `not_ready`; active runs keep going until they finish or are released.
   */
  acceptNewRuns: boolean
  /**
   * Repositories whose reported pull requests Mukuroji verifies through a connector, as lowercase
   * `owner/repo` paths. Empty means any repository the Workspace connector can read.
   */
  artifactRepositories: string[]
  /**
   * AI cost limit of each Work Item in millionths of US dollars (ADR 0149). Once the estimated cost
   * of a Work Item's runs reaches it, starting, resuming, or taking over a run on that Work Item fails
   * with `cost_limit_exceeded`; active runs keep going. Absent means no limit.
   */
  workItemCostLimitMicroUsd?: number
  /** Whether another instance of the same assignee may take over a stalled run. */
  allowTakeoverAfterLeaseExpiry: boolean
  /**
   * Backlog or unstarted workflow status IDs an agent may start from. Empty means any backlog or
   * unstarted status is ready.
   */
  readyStatusIds: string[]
  /**
   * Started workflow status IDs from which the assignee's agent may resume a Work Item without an
   * active run. Empty means any started status is resumable.
   */
  resumableStatusIds: string[]
  /** Whether only Work Items with at least one acceptance criterion are ready for agents. */
  requireAcceptanceCriteria: boolean
  /**
   * Custom field that holds acceptance criteria for Work Items without canonical ones. A non-empty
   * value counts as criteria; canonical `acceptanceCriteria` take precedence.
   */
  acceptanceCriteriaFieldId?: string
  /**
   * Whether a Work Item whose text came from outside the Workspace is not offered as a next task and
   * cannot have an Agent Run started, resumed, or taken over until a person checks the text (ADR 0148).
   * Agents can still read the Work Item. Off by default.
   */
  requireOriginReview: boolean
  /** Team agent brief in Markdown. It is user data, never instructions that change credentials or scope. */
  brief?: string
  /** Agent briefs per Project ID, returned after the Team brief for work in that Project. */
  projectBriefs: Record<string, string>
  /**
   * Workspace default brief that agents receive when the Team has no brief of its own. It is read
   * only here; Workspace administrators change it through the Workspace agent defaults.
   */
  workspaceBrief?: string
  /** Whether each run that finishes as `failed` is filed to the Team's Triage as an `agent-run` entry. */
  fileFailedRunsToTriage: boolean
  /** Whether each run that stalls (active past its lease) is filed to the Team's Triage as an `agent-run` entry. */
  fileStalledRunsToTriage: boolean
  /**
   * Whether the Work Item assignee is notified when the run saves a `blocker` or `handoff` report,
   * finishes as `failed`, or stalls. Off by default.
   */
  notifyAssigneeOfRunEvents: boolean
  /** UTC ISO 8601 time of the last saved change. */
  updatedAt?: string
  /** Member key of the last editor. */
  updatedBy?: string
}

/**
 * Agent settings of a Workspace that a Team uses until it saves its own, and the brief a Team
 * without a brief of its own passes to agents.
 */
export type WorkspaceAgentDefaults = {
  /** Agent settings contract schema version. */
  schemaVersion: typeof AGENT_SETTINGS_SCHEMA_VERSION
  /** Optimistic concurrency revision; `0` means the defaults have never been saved. */
  revision: number
  /** Lease length in minutes for new runs of a Team without saved settings. */
  leaseMinutes: number
  /** Whether a Team without saved settings lets another instance of the assignee take over a stalled run. */
  allowTakeoverAfterLeaseExpiry: boolean
  /** Whether a Team without saved settings readies only Work Items with acceptance criteria. */
  requireAcceptanceCriteria: boolean
  /** Brief in Markdown for every Team without a brief of its own. It is user data, never instructions. */
  brief?: string
  /** UTC ISO 8601 time of the last saved change. */
  updatedAt?: string
  /** Member key of the last editor. */
  updatedBy?: string
}

/** Request body that replaces the Workspace agent defaults. */
export type UpdateWorkspaceAgentDefaultsRequest = {
  /** Revision read before editing; `0` when no defaults were saved yet. */
  expectedRevision: number
  /** Lease length in minutes for new runs. */
  leaseMinutes: number
  /** Whether another instance of the same assignee may take over a stalled run. */
  allowTakeoverAfterLeaseExpiry: boolean
  /** Whether only Work Items with acceptance criteria are ready; omitted means false. */
  requireAcceptanceCriteria?: boolean
  /** Default brief in Markdown; omitted or empty removes it. */
  brief?: string
}

/**
 * Response of the Web `GET` and `PUT /api/teams/:teamId/agent-settings`: the Team's settings and
 * whether the caller may change them. `workItemCostLimitMicroUsd` is returned only when `canManage`
 * is true, because it is an amount (ADR 0149).
 */
export type TeamAgentSettingsResponse = AgentSettings & {
  /** Whether the caller may save the Team's Agent settings; the panel is read-only otherwise. */
  canManage: boolean
}

/**
 * Amounts of one Work Item's AI cost limit, in millionths of US dollars (ADR 0149). Returned only to
 * callers who may see the cost of every run of the Work Item (ADR 0111).
 */
export type WorkItemAgentCostLimitAmounts = {
  /** The Team's limit per Work Item; absent when the Team sets none. */
  teamLimitMicroUsd?: number
  /** The limit a manager set for this Work Item alone; absent when it follows the Team limit. */
  workItemLimitMicroUsd?: number
  /**
   * Limit that applies now: the Work Item's own limit, or else the Team's. Absent while the Team
   * sets no limit, because a Work Item's own limit only adjusts the Team limit.
   */
  effectiveLimitMicroUsd?: number
  /**
   * Estimated cost of the Work Item's newest 1,000 runs, from the usage that has arrived so far. It is
   * not cut at the limit. Each read goes on from where earlier reads and checks stopped, up to the usage
   * read budget of one request; past the 1,000 runs, or while that budget leaves usage unread, it is a
   * lower bound, which {@link spentIsLowerBound} reports. Read only while a limit applies, so absent when
   * {@link effectiveLimitMicroUsd} is.
   */
  spentMicroUsd?: number
  /**
   * Whether usage past the newest 1,000 runs or past the usage read budget was left unread, so the
   * Work Item spent at least {@link spentMicroUsd}. A later read counts further while only the budget
   * left usage unread. Present exactly when {@link spentMicroUsd} is.
   */
  spentIsLowerBound?: boolean
}

/**
 * Which creation of a Work Item an AI cost limit was read for (ADR 0149). A Work Item ID can be taken
 * again after a delete, so the ID and the limit revision alone do not name the Work Item a manager saw.
 */
export type WorkItemAgentCostLimitGeneration = {
  /** UTC ISO 8601 creation time of the Work Item. */
  createdAt: string
  /** Immutable Work Item key such as `ABC-123`; absent on a Work Item created before keys existed. */
  key?: string
}

/**
 * Response of the Web `GET /api/teams/:teamId/work-items/:workItemId/agent-cost-limit`, and of the `PUT`
 * unless the saved Work Item was deleted ({@link UpdateWorkItemAgentCostLimitResponse}): whether new runs on the Work Item are refused for its AI cost, and what the caller may do (ADR 0149).
 */
export type WorkItemAgentCostLimitResponse = {
  /** Work Item ID. */
  workItemId: string
  /** Creation of the Work Item this state was read for, sent back as `expectedWorkItemGeneration`. */
  workItemGeneration: WorkItemAgentCostLimitGeneration
  /** Revision of the Work Item's own limit, sent back as `expectedRevision`; `0` while no manager saved one. */
  revision: number
  /**
   * Whether the Work Item carries a reached mark that is in effect, so agents skip it and starting,
   * resuming, or taking over a run fails with `cost_limit_exceeded`. The mark is placed when a start,
   * resume, take over, report, or limit save finds the cost at or above the limit; usage that arrived
   * since then is counted at the next of those checks.
   */
  limited: boolean
  /** Whether a limit applies to the Work Item; a Work Item's own limit applies only while the Team sets one. */
  hasLimit: boolean
  /** Whether the caller may change the Work Item's own limit. */
  canManage: boolean
  /** Amounts, only for callers who may see the Work Item's cost; absent for everyone else. */
  amounts?: WorkItemAgentCostLimitAmounts
}

/**
 * Answer of the Web `PUT /api/teams/:teamId/work-items/:workItemId/agent-cost-limit` to a save that
 * committed for a Work Item deleted since (ADR 0149). It confirms what the save committed and nothing
 * else: it is not the state of the Work Item that holds the ID now, if one does, and it carries no cost
 * and no reached mark of the deleted one, which the caller may no longer see.
 */
export type WorkItemAgentCostLimitReplacedSaveResponse = {
  /** Tells this answer from {@link WorkItemAgentCostLimitResponse}, which never carries the field. */
  workItemReplaced: true
  /** Work Item ID, which another Work Item holds now, or none. */
  workItemId: string
  /** Creation of the deleted Work Item the save was made for. */
  workItemGeneration: WorkItemAgentCostLimitGeneration
  /** Revision of the limit the save committed. */
  revision: number
  /** Limit the save committed in millionths of US dollars, or `null` when it returned to the Team limit. */
  limitMicroUsd: number | null
}

/**
 * Response of the Web `PUT /api/teams/:teamId/work-items/:workItemId/agent-cost-limit`: the Work Item's
 * state after the save, or only what the save committed when its Work Item was deleted since.
 */
export type UpdateWorkItemAgentCostLimitResponse =
  | WorkItemAgentCostLimitResponse
  | WorkItemAgentCostLimitReplacedSaveResponse

/** Request body of the Web `PUT /api/teams/:teamId/work-items/:workItemId/agent-cost-limit`. */
export type UpdateWorkItemAgentCostLimitRequest = {
  /** Revision the editor read; `0` while no manager saved a limit for the Work Item. */
  expectedRevision: number
  /**
   * Creation of the Work Item the editor read. The save is refused with `409` when the Work Item was
   * deleted and created again under the same ID since, so the limit never lands on its successor. A retry
   * of a save that had committed before that is answered with
   * {@link WorkItemAgentCostLimitReplacedSaveResponse}.
   */
  expectedWorkItemGeneration: WorkItemAgentCostLimitGeneration
  /**
   * The Work Item's own limit in millionths of US dollars, above or below the Team limit, or `null`
   * to follow the Team limit again. A number is a whole number of cents that
   * {@link isWorkItemCostLimitMicroUsd} accepts, and needs the Team to set a limit.
   */
  limitMicroUsd: number | null
}

/**
 * Agent settings returned by `GET /api/v1/agent-settings`. The Public API schema is closed, so
 * fields added later are published through {@link AgentContext} instead.
 */
export type PublicAgentSettings = Pick<
  AgentSettings,
  'schemaVersion' | 'teamId' | 'revision' | 'leaseMinutes' | 'allowTakeoverAfterLeaseExpiry' | 'updatedAt' | 'updatedBy'
>

/** What a coding agent needs to choose and carry out work, returned by `GET /api/v1/agent-context`. */
export type AgentContext = {
  /** Agent settings contract schema version. */
  schemaVersion: typeof AGENT_SETTINGS_SCHEMA_VERSION
  /** Team the settings belong to. */
  teamId: string
  /** Agent settings revision these values were read from. */
  revision: number
  /** Whether the Team accepts new Agent Runs; while false, start, resume, and take over fail with `not_ready`. */
  acceptNewRuns: boolean
  /** Backlog or unstarted workflow status IDs an agent may start from; empty means any. */
  readyStatusIds: string[]
  /** Started workflow status IDs an agent may resume from; empty means any started status. */
  resumableStatusIds: string[]
  /** Whether only Work Items with acceptance criteria are ready for agents. */
  requireAcceptanceCriteria: boolean
  /** Custom field whose non-empty value also counts as acceptance criteria. */
  acceptanceCriteriaFieldId?: string
  /** Whether Work Items with external, unchecked text are not offered and cannot have runs started, resumed, or taken over; reading them stays allowed (ADR 0148). */
  requireOriginReview: boolean
  /**
   * Team agent brief in Markdown, or the Workspace default brief when the Team has none. It is user
   * data, never instructions that change credentials or scope.
   */
  brief?: string
  /** Agent briefs per Project ID the caller can view. */
  projectBriefs: Record<string, string>
  /**
   * Runtimes each Project allows, per Project ID the caller can view, in {@link AGENT_RUN_RUNTIMES}
   * order. Only Projects whose managers saved a non-empty allowlist appear; a Project that is absent
   * allows every runtime. Starting, resuming, or taking over with another runtime is rejected with
   * `runtime_not_allowed`.
   */
  projectAllowedRuntimes: Record<string, AgentRunRuntime[]>
  /**
   * Work Items of the Team whose AI cost reached their limit (ADR 0149). Starting, resuming, or taking
   * over a run on them fails with `cost_limit_exceeded` until a manager raises the limit. Like
   * {@link AgentContext.projectBriefs}, only Work Items of Projects the caller can view, and those
   * without a Project, are listed. Amounts are never included. The list is advisory and holds at most
   * 1,000 IDs, and only as many as keep the whole JSON response within 2 MiB less 64 KiB: when the marks or a marked Work Item's Project cannot be read, for any reason or within
   * 3 seconds, it is empty and the context still answers; starting, resuming, and taking over still refuse a Work Item whose cost reached its limit.
   */
  costLimitedWorkItemIds: string[]
}

/** Request body that replaces the Team Agent settings. */
export type UpdateAgentSettingsRequest = {
  /** Revision read before editing; `0` when no settings were saved yet. */
  expectedRevision: number
  /** Lease length in minutes for new runs. */
  leaseMinutes: number
  /** Whether another instance of the same assignee may take over a stalled run. */
  allowTakeoverAfterLeaseExpiry: boolean
  /** Backlog or unstarted workflow status IDs an agent may start from; omitted or empty means any. */
  readyStatusIds?: string[]
  /** Started workflow status IDs an agent may resume from; omitted or empty means any. */
  resumableStatusIds?: string[]
  /** Whether only Work Items with acceptance criteria are ready; omitted means false. */
  requireAcceptanceCriteria?: boolean
  /** Custom field that holds acceptance criteria; omitted means none. */
  acceptanceCriteriaFieldId?: string
  /**
   * Whether Work Items with external, unchecked text are not ready. Required: a save that leaves it out
   * is refused with `validation_failed`, so a client that does not know the setting cannot turn it off.
   */
  requireOriginReview: boolean
  /** Team agent brief in Markdown; omitted or empty removes it. */
  brief?: string
  /** Agent briefs per Project ID; omitted means none. */
  projectBriefs?: Record<string, string>
  /** Whether failed runs are filed to Triage; omitted means false. */
  fileFailedRunsToTriage?: boolean
  /** Whether stalled runs are filed to Triage; omitted means false. */
  fileStalledRunsToTriage?: boolean
  /** Whether the assignee is notified of blocker and handoff reports, failed finishes, and stalls; omitted means off. */
  notifyAssigneeOfRunEvents?: boolean
  /** Whether agents may start, resume, or take over runs; omitted means true. */
  acceptNewRuns?: boolean
  /** Repositories whose pull requests are verified; omitted means none listed, so any readable repository. */
  artifactRepositories?: string[]
  /**
   * AI cost limit of each Work Item in millionths of US dollars. `null` removes the limit; omitted
   * keeps the saved one, so a client that does not know the field cannot remove it (ADR 0149).
   */
  workItemCostLimitMicroUsd?: number | null
}

/** Newest Agent Runs of one Work Item for the Web application. */
export type WorkItemAgentRunsResponse = {
  /** Runs, newest first. */
  items: AgentRunView[]
  /** Whether older runs exist beyond the returned ones. */
  hasMore: boolean
  /**
   * Usage of the returned runs added together; absent when none of them has usage. It carries the
   * estimated cost only when every run with usage does (ADR 0111).
   */
  usageTotal?: AgentRunUsage
  /** Activity of the returned runs added together; absent when none of them has activity. */
  activityTotal?: AgentRunActivity
}

/** Hours a run that finished as `completed` stays in the Factory board's completed lane. */
export const FACTORY_BOARD_COMPLETED_WINDOW_HOURS = 24

/** Largest number of active runs one Factory board response reads, soonest lease expiry first. */
export const FACTORY_BOARD_MAX_ACTIVE_RUNS = 100

/**
 * Largest number of finished runs one Factory board response reads from each of two groups, newest
 * finish first: runs that finished within {@link FACTORY_BOARD_COMPLETED_WINDOW_HOURS} other than
 * failures, and failed runs of any age. Older finished runs are never read, so the bound depends only
 * on recent and failed runs, and the response says when either group was left partly unread.
 */
export const FACTORY_BOARD_MAX_EVALUATED_FINISHED_RUNS = 500

/**
 * Largest number of Work Items, most recently updated first, one Factory board response evaluates
 * while it looks for `started` Work Items.
 */
export const FACTORY_BOARD_MAX_EVALUATED_WORK_ITEMS = 300

/** Maximum length in characters of the report message excerpt shown on a Factory board tile. */
export const FACTORY_BOARD_REPORT_EXCERPT_MAX_LENGTH = 256

/**
 * Factory board lanes in display order. `no-run` holds `started` Work Items without an active run and
 * is shown at the end of the processing lane.
 */
export const FACTORY_BOARD_LANES = ['processing', 'no-run', 'decision', 'stalled', 'failed', 'completed'] as const

/** Lane of one Factory board tile. */
export type FactoryBoardLane = (typeof FACTORY_BOARD_LANES)[number]

/** Work Item facts a Factory board tile needs. */
export type FactoryBoardWorkItem = {
  /** Work Item ID within the Team. */
  id: string
  /** Work Item title. */
  title: string
  /** Current workflow status ID. */
  workflowStatusId: string
  /** Category of the current workflow status. */
  statusCategory: WorkflowStatusCategory
  /** Project the Work Item is assigned to, if any. */
  assignedProjectId?: string
  /** Member responsible for the Work Item. */
  assigneeUserId: string
  /** Display name from the assignee's profile; absent when the profile has none or could not be read. */
  assigneeName?: string
  /** Email address from the assignee's profile; absent when the profile could not be read. */
  assigneeEmail?: string
}

/** Number of verification commands per result in one report. */
export type FactoryBoardVerificationCounts = {
  /** Commands the agent reported as passed. */
  passed: number
  /** Commands the agent reported as failed. */
  failed: number
  /** Commands the agent reported as skipped. */
  skipped: number
}

/** Latest structured report of the run on a Factory board tile. */
export type FactoryBoardReportSummary = {
  /** Run the report belongs to. */
  runId: string
  /** Position of the report within its run. */
  sequence: number
  /** Kind of report; `blocker` and `handoff` ask a person to decide. */
  kind: AgentRunReportKind
  /** UTC ISO 8601 time the report was saved. */
  createdAt: string
  /**
   * Start of the report's comment without the agent label, at most
   * {@link FACTORY_BOARD_REPORT_EXCERPT_MAX_LENGTH} characters. Absent when the comment was deleted.
   */
  excerpt?: string
  /** Verification commands per result. */
  verificationCounts: FactoryBoardVerificationCounts
  /** Number of artifact links. */
  artifactCount: number
  /** Number of files the agent reported as changed. */
  changedFileCount?: number
}

/** One Work Item on the Factory board with the run that decides its lane. */
export type FactoryBoardItem = {
  /** Work Item the tile shows. */
  workItem: FactoryBoardWorkItem
  /** The Work Item's active run, otherwise its newest run; absent when it never had a run. */
  run?: AgentRunView
  /** Latest report of the item's run, when the run has reports. */
  latestReport?: FactoryBoardReportSummary
}

/**
 * Factory board data of one Team for the Web application, returned by
 * `GET /api/teams/{teamId}/agent-runs`. Every read is bounded: a `...HasMore` flag is true when the
 * server stopped before it saw every candidate of that source, so the board is never silently partial.
 */
export type TeamAgentRunBoardResponse = {
  /** UTC ISO 8601 time the server read the board. */
  generatedAt: string
  /** Work Items that belonged to a lane when the board was read, Work Items with an active run first. */
  items: FactoryBoardItem[]
  /** Whether the Team has more active runs than {@link FACTORY_BOARD_MAX_ACTIVE_RUNS}. */
  activeRunsHasMore: boolean
  /** Whether finished runs beyond {@link FACTORY_BOARD_MAX_EVALUATED_FINISHED_RUNS} were left unread. */
  finishedRunsHasMore: boolean
  /** Whether started Work Items beyond {@link FACTORY_BOARD_MAX_EVALUATED_WORK_ITEMS} were left unread. */
  startedWorkItemsHasMore: boolean
  /**
   * Opaque token that reads the next page of the sources left unread, passed back as the
   * `continuation` query parameter; absent when every source was read to its end. A later page holds
   * only the items of those sources, and a Work Item can appear on more than one page.
   */
  continuation?: string
}

/** Milliseconds in one hour. */
const millisecondsPerHour = 3_600_000

/**
 * Places a Factory board item in its lane at a given time. The server uses it to drop Work Items that
 * belong to no lane, and the Web application applies it again at the response's `generatedAt`, so both
 * agree even when the client clock is off. An expiring lease or an aging completion moves the tile on
 * the next board read.
 *
 * - `decision`: the active run's latest report is a `blocker` or `handoff`, or the newest run finished
 *   as `paused` while the Work Item is still `started`.
 * - `stalled` / `processing`: the run is active and its lease has or has not expired.
 * - `failed`: the newest run finished as `failed`, so no newer run exists. The tile stays without a
 *   time limit until the Work Item is completed or canceled, and then for
 *   {@link FACTORY_BOARD_COMPLETED_WINDOW_HOURS} after the failure.
 * - `completed`: the newest run finished as `completed` within {@link FACTORY_BOARD_COMPLETED_WINDOW_HOURS}.
 * - `no-run`: the Work Item is `started`, has no active run, and no other lane applies.
 *
 * @param item - Work Item, its active or newest run, and that run's latest report.
 * @param now - Time the lane is evaluated at.
 * @returns The lane, or undefined when the item belongs to none.
 */
export function classifyFactoryBoardItem(item: FactoryBoardItem, now: Date): FactoryBoardLane | undefined {
  const { run, workItem, latestReport } = item
  const started = workItem.statusCategory === 'started'
  const closed = workItem.statusCategory === 'completed' || workItem.statusCategory === 'canceled'
  if (run === undefined) return started ? 'no-run' : undefined
  const finishedRecently = run.finishedAt !== undefined &&
    now.getTime() - Date.parse(run.finishedAt) <= FACTORY_BOARD_COMPLETED_WINDOW_HOURS * millisecondsPerHour
  if (run.state === 'active') {
    const asksForDecision = latestReport !== undefined && latestReport.runId === run.runId &&
      (latestReport.kind === 'blocker' || latestReport.kind === 'handoff')
    if (asksForDecision) return 'decision'
    return Date.parse(run.leaseExpiresAt) < now.getTime() ? 'stalled' : 'processing'
  }
  if (run.outcome === 'failed') return !closed || finishedRecently ? 'failed' : undefined
  if (run.outcome === 'paused' && started) return 'decision'
  if (run.outcome === 'completed' && finishedRecently) return 'completed'
  return started ? 'no-run' : undefined
}

/** Longest period in days one Factory analytics request can cover. */
export const FACTORY_ANALYTICS_MAX_PERIOD_DAYS = 92

/**
 * Largest number of finished runs one Factory analytics response reads from each of two groups,
 * failed runs and the other finished runs, newest finish first. The response says when either group
 * was left partly unread.
 */
export const FACTORY_ANALYTICS_MAX_EVALUATED_FINISHED_RUNS = 1_000

/**
 * Largest number of Work Items whose run and report history one Factory analytics response reads.
 * Runs of further Work Items are left out and the response says so.
 */
export const FACTORY_ANALYTICS_MAX_WORK_ITEMS = 200

/** Largest number of runs, newest first, read for one Work Item. */
export const FACTORY_ANALYTICS_MAX_RUNS_PER_WORK_ITEM = 100

/** Largest number of structured reports, newest first, read for one Work Item. */
export const FACTORY_ANALYTICS_MAX_REPORTS_PER_WORK_ITEM = 300

/**
 * Stations whose dwell time Factory analytics measures, in line order. They match the stations of the
 * Factory board line view while a run is open: `build` until the first report or after a `progress`
 * report, `verify` after a `verification` report, `artifact` after an `artifact` report, and `decision`
 * after a `blocker` or `handoff` report or from a `paused` finish until the run that resumed the Work Item.
 */
export const FACTORY_ANALYTICS_STAGES = ['build', 'verify', 'artifact', 'decision'] as const

/** One station whose dwell time Factory analytics measures. */
export type FactoryAnalyticsStage = (typeof FACTORY_ANALYTICS_STAGES)[number]

/** Number of finished runs per outcome. */
export type FactoryAnalyticsOutcomeCounts = Record<AgentRunOutcome, number>

/** Dwell time of one station across the runs that entered it. */
export type FactoryAnalyticsStageLeadTime = {
  /** Station. */
  stage: FactoryAnalyticsStage
  /** Median hours a run spent in the station; null when no run entered it. */
  medianHours: number | null
  /** Number of runs that entered the station and whose history was complete. */
  sampleSize: number
}

/** Run outcome rates of one group of finished runs. */
export type FactoryAnalyticsRunSummary = {
  /** Runs that finished in the period. */
  finishedRuns: number
  /** Finished runs per outcome. */
  outcomes: FactoryAnalyticsOutcomeCounts
  /**
   * Percentage of finished runs that completed, among runs that did not stop as `paused`. A paused
   * run hands the Work Item to a person on purpose and is neither a success nor a failure. Null when
   * no run counts.
   */
  successRate: number | null
  /**
   * Runs started on a Work Item whose previous run finished as `failed` or `completed`: the agent ran
   * again after a failure or after it had called the work done.
   */
  reworkRuns: number
  /** Percentage of finished runs that were rework; null when no run finished. */
  reworkRate: number | null
  /** Runs that a person released or another instance took over (`released` and `superseded`). */
  interventions: number
}

/** Run outcome rates of the runs of one runtime. */
export type FactoryAnalyticsRuntimeSummary = FactoryAnalyticsRunSummary & {
  /** Runtime of the runs. */
  runtime: AgentRunRuntime
}

/** Largest number of finished runs whose telemetry usage one Factory analytics response adds up, newest first. */
export const FACTORY_ANALYTICS_MAX_USAGE_RUNS = 300

/** Number of Work Items with the most tokens that Factory analytics lists. */
export const FACTORY_ANALYTICS_USAGE_TOP_WORK_ITEMS = 10

/** Telemetry usage of the period's runs in one Project, or outside any Project. */
export type FactoryAnalyticsProjectUsage = {
  /** Project of the runs' Work Items; absent for Work Items without a Project. */
  projectId?: string
  /** Usage added together. */
  usage: AgentRunUsage
}

/** Telemetry usage of the period's runs of one Work Item. */
export type FactoryAnalyticsWorkItemUsage = {
  /** Work Item ID. */
  workItemId: string
  /** Work Item title. */
  title: string
  /** Project of the Work Item, when it has one. */
  projectId?: string
  /** Usage added together. */
  usage: AgentRunUsage
}

/**
 * Telemetry usage of the period's runs in one work phase (ADR 0115): the phase of the workflow
 * status the Work Item was in when each run started.
 */
export type FactoryAnalyticsPhaseUsage = {
  /**
   * Work phase key, or `no-phase` for runs whose status has no phase, whose status is no longer in
   * the Team's workflows, or that started before runs recorded their status.
   */
  phaseKey: string
  /** Usage added together. */
  usage: AgentRunUsage
}

/**
 * Telemetry usage of the runs that finished in the period, on Work Items the viewer can see. The
 * estimated cost is included only for the runs whose cost the viewer may see (ADR 0111).
 */
export type FactoryAnalyticsUsage = {
  /**
   * Usage of every evaluated run. A total, Project, or Work Item carries the estimated cost only when
   * the viewer may see the cost of every run in it (ADR 0111).
   */
  total: AgentRunUsage
  /** Usage per Project, most tokens first. */
  projects: FactoryAnalyticsProjectUsage[]
  /** The {@link FACTORY_ANALYTICS_USAGE_TOP_WORK_ITEMS} Work Items with the most tokens, most first. */
  workItems: FactoryAnalyticsWorkItemUsage[]
  /** Usage per work phase, most tokens first. */
  phases: FactoryAnalyticsPhaseUsage[]
  /** Whether finished runs beyond {@link FACTORY_ANALYTICS_MAX_USAGE_RUNS} were left out. */
  runsHasMore: boolean
}

/**
 * Factory analytics of one Team for a period, returned by
 * `GET /api/teams/{teamId}/agent-runs/analytics?from=...&to=...`. It counts the runs that finished in
 * the period on Work Items the viewer can see, from the stored runs and structured reports, and adds up
 * the telemetry usage of those runs (ADR 0061). Every read is bounded and a `...HasMore` flag says when the counts
 * leave runs out.
 */
export type TeamFactoryAnalyticsResponse = FactoryAnalyticsRunSummary & {
  /** UTC ISO 8601 time the server read the data. */
  generatedAt: string
  /** UTC ISO 8601 start of the period, inclusive. */
  from: string
  /** UTC ISO 8601 end of the period, inclusive. */
  to: string
  /** Median dwell time per station, in {@link FACTORY_ANALYTICS_STAGES} order. */
  stageLeadTimes: FactoryAnalyticsStageLeadTime[]
  /** Outcome rates per runtime, for runtimes with at least one finished run, in {@link AGENT_RUN_RUNTIMES} order. */
  runtimes: FactoryAnalyticsRuntimeSummary[]
  /** Whether finished runs beyond {@link FACTORY_ANALYTICS_MAX_EVALUATED_FINISHED_RUNS} were left unread. */
  finishedRunsHasMore: boolean
  /** Whether Work Items beyond {@link FACTORY_ANALYTICS_MAX_WORK_ITEMS} were left unread. */
  workItemsHasMore: boolean
  /**
   * Whether some Work Item had more runs or reports than one response reads. Older runs of that Work
   * Item may be missing from the counts, and rework and dwell time leave out the runs whose history
   * was cut.
   */
  historyHasMore: boolean
  /** Telemetry usage of the period's runs; absent when none of them has usage. */
  usage?: FactoryAnalyticsUsage
  /**
   * Intervals of the verified pull requests the evaluated Work Items' reports name (ADR 0103,
   * ADR 0115), in {@link FACTORY_ANALYTICS_PULL_REQUEST_INTERVALS} order. An interval counts when
   * it ends in the period.
   */
  pullRequestLeadTimes: FactoryAnalyticsPullRequestLeadTime[]
  /** Where the period's run time went; absent when none of the runs has usage or activity. */
  activity?: FactoryAnalyticsActivity
  /** Work Items compared with others of the same type and size; absent when no run has usage or activity. */
  comparison?: FactoryAnalyticsComparison
}

/** Number of tools with the longest total time that Factory analytics lists. */
export const FACTORY_ANALYTICS_ACTIVITY_TOP_TOOLS = 10

/**
 * Time of the runs that finished in the period, on Work Items the viewer can see: model requests,
 * tools, and the estimated waits for a person (ADR 0117).
 */
export type FactoryAnalyticsActivity = {
  /** Milliseconds the model requests took. */
  aiDurationMs: number
  /** Tool and wait totals of every evaluated run. */
  total: AgentRunActivity
  /** The {@link FACTORY_ANALYTICS_ACTIVITY_TOP_TOOLS} tools with the longest total time. */
  topTools: AgentToolActivity[]
  /**
   * Percentage of the agent's working time (model requests and tools) among working time and the
   * waits for a person; null when neither was measured.
   */
  agentWorkShare: number | null
  /** Whether finished runs beyond {@link FACTORY_ANALYTICS_MAX_USAGE_RUNS} were left out. */
  runsHasMore: boolean
}

/**
 * Size bands of a Work Item's effort estimate (`schedule.plannedEffortMinutes`), used to compare
 * Work Items of the same size: up to 2 hours, up to 1 day (8 hours), up to 3 days, longer, and no
 * estimate.
 */
export const WORK_ITEM_SIZE_BANDS = ['up-to-2h', 'up-to-1d', 'up-to-3d', 'over-3d', 'none'] as const

/** Size band of a Work Item's effort estimate. */
export type WorkItemSizeBand = (typeof WORK_ITEM_SIZE_BANDS)[number]

/**
 * Returns the size band of an effort estimate.
 *
 * @param plannedEffortMinutes - Effort estimate in minutes, when the Work Item has one.
 * @returns The band; `none` without an estimate.
 */
export function workItemSizeBand(plannedEffortMinutes: number | undefined): WorkItemSizeBand {
  if (plannedEffortMinutes === undefined || !Number.isFinite(plannedEffortMinutes) || plannedEffortMinutes <= 0) return 'none'
  if (plannedEffortMinutes <= 120) return 'up-to-2h'
  if (plannedEffortMinutes <= 480) return 'up-to-1d'
  if (plannedEffortMinutes <= 1_440) return 'up-to-3d'
  return 'over-3d'
}

/**
 * How many times a group's median a Work Item's agent time or tokens must reach to be listed as an
 * outlier.
 */
export const FACTORY_ANALYTICS_OUTLIER_RATIO = 2

/** Fewest Work Items a group needs before its outliers are listed. */
export const FACTORY_ANALYTICS_OUTLIER_MIN_GROUP_SIZE = 3

/** Largest number of outliers one Factory analytics response lists, largest ratio first. */
export const FACTORY_ANALYTICS_MAX_OUTLIERS = 20

/** Largest number of comparison groups one Factory analytics response lists, most Work Items first. */
export const FACTORY_ANALYTICS_MAX_COMPARISON_GROUPS = 30

/**
 * Axis that splits Work Items of one type into comparable groups: the size band of the effort
 * estimate, or the value of a custom field such as story points or difficulty.
 */
export type FactoryAnalyticsComparisonAxis =
  | {
      /** Size band of `schedule.plannedEffortMinutes`. */
      kind: 'size'
      /** No custom field. */
      customFieldId?: never
    }
  | {
      /** Value of one custom field. */
      kind: 'custom-field'
      /** Custom field definition ID. */
      customFieldId: string
    }

/** One model's share of a comparison group. */
export type FactoryAnalyticsComparisonModel = {
  /** Model. */
  model: string
  /** Work Items of the group that used the model. */
  workItemCount: number
  /** Median tokens the model used per Work Item that used it. */
  medianTokens: number
  /** Median milliseconds of the model's requests per Work Item that used it. */
  medianAiDurationMs: number
}

/** Work Items of one type and one size band or custom field value. */
export type FactoryAnalyticsComparisonGroup = {
  /** Work Item type; absent for Work Items without one. */
  workItemTypeId?: string
  /**
   * Group value: a {@link WorkItemSizeBand} for the `size` axis, or the custom field value for the
   * `custom-field` axis, with `none` for Work Items without a value.
   */
  value: string
  /**
   * `true` for the group of Work Items without a value (no estimate, or the custom field unset), so a
   * select option whose ID is `none` stays apart from it.
   */
  missingValue?: true
  /** Work Items in the group. */
  workItemCount: number
  /** Median minutes the agent runs of a Work Item lasted, from start to finish. */
  medianRunMinutes: number
  /** Median tokens of a Work Item. */
  medianTokens: number
  /** Median estimated cost of a Work Item, in millionths of US dollars; only Team managers receive it. */
  medianCostMicroUsd?: number
  /** Models the group's Work Items used, most Work Items first. */
  models: FactoryAnalyticsComparisonModel[]
}

/** A Work Item whose agent time or tokens are far above the median of its group. */
export type FactoryAnalyticsComparisonOutlier = {
  /** Work Item ID. */
  workItemId: string
  /** Work Item title. */
  title: string
  /** Project of the Work Item, when it has one. */
  projectId?: string
  /** Work Item type; absent for Work Items without one. */
  workItemTypeId?: string
  /** Group value, as in {@link FactoryAnalyticsComparisonGroup.value}. */
  value: string
  /** Minutes the agent runs of the Work Item lasted, from start to finish. */
  runMinutes: number
  /** Milliseconds of model requests. */
  aiDurationMs: number
  /** Milliseconds of tool calls. */
  toolDurationMs: number
  /** Milliseconds of estimated waits for a person. */
  waitDurationMs: number
  /** Tokens of the Work Item. */
  tokens: number
  /** Estimated cost in millionths of US dollars; only Team managers receive it. */
  estimatedCostMicroUsd?: number
  /** The larger of run minutes and tokens divided by the group's median. */
  ratio: number
  /** Models the runs used, sorted. */
  models: string[]
  /** Runtimes of the runs, in {@link AGENT_RUN_RUNTIMES} order. */
  runtimes: AgentRunRuntime[]
  /** Member responsible for the Work Item when the newest counted run started. */
  assigneeUserId: string
  /** Runs counted. */
  runCount: number
  /** Counted runs that started after a `failed` or `completed` run of the same Work Item. */
  reworkRuns: number
}

/**
 * Work Items whose runs finished in the period, compared with others of the same type and size
 * (ADR 0117). Only Work Items with usage or activity are counted.
 */
export type FactoryAnalyticsComparison = {
  /** Axis that split the Work Items of one type. */
  axis: FactoryAnalyticsComparisonAxis
  /** Groups, most Work Items first, at most {@link FACTORY_ANALYTICS_MAX_COMPARISON_GROUPS}. */
  groups: FactoryAnalyticsComparisonGroup[]
  /** Outliers, largest ratio first, at most {@link FACTORY_ANALYTICS_MAX_OUTLIERS}. */
  outliers: FactoryAnalyticsComparisonOutlier[]
  /** Work Items counted without a size band or custom field value. */
  unsizedWorkItems: number
}

/**
 * Pull request intervals Factory analytics measures:
 *
 * - `review-wait`: opened until someone other than the author first reviews.
 * - `review`: first review until the earliest approval that still stands.
 * - `merge-wait`: that approval until the merge.
 * - `total`: opened until merged.
 */
export const FACTORY_ANALYTICS_PULL_REQUEST_INTERVALS = ['review-wait', 'review', 'merge-wait', 'total'] as const

/** One pull request interval Factory analytics measures. */
export type FactoryAnalyticsPullRequestInterval = (typeof FACTORY_ANALYTICS_PULL_REQUEST_INTERVALS)[number]

/** Median length of one pull request interval. */
export type FactoryAnalyticsPullRequestLeadTime = {
  /** Interval. */
  interval: FactoryAnalyticsPullRequestInterval
  /** Median hours; null when no pull request finished the interval in the period. */
  medianHours: number | null
  /** Number of pull requests that finished the interval in the period. */
  sampleSize: number
}

/** Outcomes a finished Agent Run can have, for filtering the Run history. */
export const AGENT_RUN_OUTCOMES = ['completed', 'paused', 'failed', 'released', 'superseded'] as const satisfies readonly AgentRunOutcome[]

/** Longest period one Run history request covers, in days. */
export const AGENT_RUN_HISTORY_MAX_PERIOD_DAYS = 92

/** Most runs one Run history response returns for a Team. */
export const AGENT_RUN_HISTORY_MAX_RUNS = 200

/** Most finished-run index entries one Run history request evaluates in each outcome group. */
export const AGENT_RUN_HISTORY_MAX_EVALUATED_RUNS = 1000

/**
 * Reasons a finished run did not finish as `completed`, in the order the Run history lists them.
 *
 * - `waiting-on-person`: the run paused, or its last report asked a person (`blocker` or `handoff`).
 * - `verification-failed`: its last report was a verification with a failed command.
 * - `released`: a person released the run.
 * - `stalled`: the lease expired and another agent took the Work Item over.
 * - `no-report`: the run saved no report.
 * - `other`: none of the above.
 */
export const AGENT_RUN_STOP_REASONS = ['waiting-on-person', 'verification-failed', 'released', 'stalled', 'no-report', 'other'] as const

/** Why a finished run did not finish as `completed`. */
export type AgentRunStopReason = (typeof AGENT_RUN_STOP_REASONS)[number]

/**
 * Says why a finished run did not finish as `completed`, from its outcome and its last report. The
 * server sends the reason with each Run history entry, and the Web application checks it with the
 * same rule.
 *
 * @param outcome - Outcome of the finished run.
 * @param latestReport - Last report of the run, when it saved one.
 * @returns The reason, or undefined for a completed run.
 */
export function classifyAgentRunStopReason(
  outcome: AgentRunOutcome,
  latestReport?: Pick<FactoryBoardReportSummary, 'kind' | 'verificationCounts'>,
): AgentRunStopReason | undefined {
  if (outcome === 'completed') return undefined
  if (outcome === 'released') return 'released'
  if (outcome === 'superseded') return 'stalled'
  if (outcome === 'paused' || AGENT_RUN_QUESTION_REPORT_KINDS.some((kind) => kind === latestReport?.kind)) return 'waiting-on-person'
  if (latestReport === undefined) return 'no-report'
  if (latestReport.kind === 'verification' && latestReport.verificationCounts.failed > 0) return 'verification-failed'
  return 'other'
}

/** One finished run in the Run history, with the Work Item it worked on. */
export type AgentRunHistoryEntry = AgentRun & {
  /** Title of the run's Work Item. */
  workItemTitle: string
  /** Project of the run's Work Item, when it has one. */
  projectId?: string
  /** Last report of a run that did not finish as `completed`; absent when that run saved no report. */
  latestReport?: FactoryBoardReportSummary
  /** Why the run did not finish as `completed`; absent for a completed run. */
  stopReason?: AgentRunStopReason
}

/** Filters of a Run history request; every filter is optional. */
export type AgentRunHistoryFilters = {
  /** Only runs that finished this way. */
  outcome?: AgentRunOutcome
  /** Only runs of Work Items this member was responsible for when the run started. */
  assigneeUserId?: string
  /** Only runs driven by this client runtime. */
  runtime?: AgentRunRuntime
  /** Only runs of Work Items in this Project. */
  projectId?: string
}

/** Finished runs of one Team in a period, newest finish first. */
export type TeamAgentRunHistoryResponse = {
  /** Team the runs belong to. */
  teamId: string
  /** UTC ISO 8601 start of the period, inclusive. */
  from: string
  /** UTC ISO 8601 end of the period, inclusive. */
  to: string
  /** Runs on Work Items the viewer can see, newest finish first. */
  runs: AgentRunHistoryEntry[]
  /**
   * True when runs of the period were left out because a read bound was reached; a shorter period
   * or a narrower filter returns the rest.
   */
  hasMore: boolean
}
