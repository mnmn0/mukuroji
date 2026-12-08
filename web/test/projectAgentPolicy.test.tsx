import { afterEach, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  getProjectAgentPolicy,
  readProjectAgentPolicyResponse,
  updateProjectAgentPolicy,
} from '../src/features/project-agent-policy/api/projectAgentPolicy'
import { ProjectAgentPolicyApiError } from '../src/features/project-agent-policy/api/errors'
import {
  projectAgentActivityRunsFixture,
  projectAgentPolicyFixture,
} from '../src/features/project-agent-policy/fixtures'
import {
  createProjectAgentPolicyDraft,
  createUpdateProjectAgentPolicyRequest,
  isProjectAgentPolicyDraftChanged,
  listProjectAgentRuntimeOptions,
  readProjectAgentActivityState,
  summarizeProjectAgentActivity,
  toggleProjectAgentRuntime,
} from '../src/features/project-agent-policy/model/projectAgentPolicyForm'
import {
  readProjectAgentPolicySaveFailure,
  shouldRetainProjectAgentPolicySaveContext,
} from '../src/features/project-agent-policy/mutations/useSaveProjectAgentPolicy'
import { ProjectAgentPolicyPanel } from '../src/features/project-agent-policy/ui/ProjectAgentPolicyPanel'
import { ProjectAgentPolicySection } from '../src/features/project-agent-policy/ui/ProjectAgentPolicySection'
import { createTranslator } from '../src/shared/i18n/i18n'

const originalFetch = globalThis.fetch
const t = createTranslator('en')
const mutationContext = { correlationId: 'correlation-1', idempotencyKey: 'idempotency-1' }

afterEach(() => {
  globalThis.fetch = originalFetch
})

/** One request captured by the fake fetch. */
type RecordedRequest = {
  /** Request URL. */
  url: string
  /** Request options. */
  init: RequestInit
}

/**
 * Replaces fetch with a fake that answers every request with one response.
 *
 * @param body - JSON response body.
 * @param status - HTTP status.
 * @returns Requests the fake received.
 */
function installFetch(body: unknown, status = 200): RecordedRequest[] {
  const requests: RecordedRequest[] = []
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), init: init ?? {} })
    return Response.json(body, { status })
  }
  return requests
}

/**
 * Renders the panel with the loaded fixture and the given overrides.
 *
 * @param overrides - Props replacing the defaults.
 * @returns The rendered markup.
 */
function renderPanel(overrides: Partial<Parameters<typeof ProjectAgentPolicyPanel>[0]> = {}): string {
  return renderToStaticMarkup(
    <ProjectAgentPolicyPanel
      activityDays={30}
      activityPartial={false}
      activityRows={summarizeProjectAgentActivity(projectAgentActivityRunsFixture)}
      activityState="ready"
      draft={createProjectAgentPolicyDraft(projectAgentPolicyFixture)}
      hasLoadError={false}
      hasRevisionConflict={false}
      isDirty={false}
      isLoading={false}
      isSaving={false}
      locale="en"
      policy={projectAgentPolicyFixture}
      readOnly={false}
      t={t}
      onDraftChange={() => undefined}
      onReload={() => undefined}
      onRetry={() => undefined}
      onRetryActivity={() => undefined}
      onSave={() => undefined}
      {...overrides}
    />,
  )
}

describe('Project agent policy API', () => {
  test('reads and saves the policy with idempotency headers', async () => {
    const requests = installFetch({ ...projectAgentPolicyFixture, unexpected: true })
    expect(await getProjectAgentPolicy('token', 'team-platform', 'project-api')).toEqual(projectAgentPolicyFixture)
    expect(requests[0]?.url).toEndWith('/teams/team-platform/projects/project-api/agent-policy')

    const body = { expectedRevision: 3, allowedRuntimes: ['codex'] } as const
    await updateProjectAgentPolicy('token', 'team-platform', 'project-api', body, mutationContext)
    expect(requests[1]?.init.method).toBe('PUT')
    expect(new Headers(requests[1]?.init.headers).get('Idempotency-Key')).toBe('idempotency-1')
    expect(JSON.parse(String(requests[1]?.init.body))).toEqual(body)
  })

  test('escapes the Team and Project in the path', async () => {
    const requests = installFetch({ ...projectAgentPolicyFixture, teamId: 'team/one', projectId: 'project one' })
    await getProjectAgentPolicy('token', 'team/one', 'project one')
    expect(requests[0]?.url).toEndWith('/teams/team%2Fone/projects/project%20one/agent-policy')
  })

  test('rejects an unsupported shape and a response for another Project', async () => {
    for (const invalid of [
      { ...projectAgentPolicyFixture, schemaVersion: 2 },
      { ...projectAgentPolicyFixture, revision: -1 },
      { ...projectAgentPolicyFixture, allowedRuntimes: ['cursor'] },
      { ...projectAgentPolicyFixture, allowedRuntimes: ['codex', 'codex'] },
      { ...projectAgentPolicyFixture, canEdit: 'yes' },
      { ...projectAgentPolicyFixture, projectId: '' },
      undefined,
    ]) {
      expect(readProjectAgentPolicyResponse(invalid)).toBeUndefined()
    }
    installFetch({ ...projectAgentPolicyFixture, projectId: 'project-console' })
    await expect(getProjectAgentPolicy('token', 'team-platform', 'project-api'))
      .rejects.toMatchObject({ status: 502 })
  })

  test('reports a refusal with its status and code', async () => {
    installFetch({ code: 'ProjectAgentPolicyForbidden', message: 'Only a Project manager can change this.' }, 403)
    const failure = await getProjectAgentPolicy('token', 'team-platform', 'project-api').catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ProjectAgentPolicyApiError)
    expect(failure).toMatchObject({ status: 403, code: 'ProjectAgentPolicyForbidden' })
  })
})

describe('Project agent policy save failures', () => {
  test('maps each status to the feedback the operator sees', () => {
    expect(readProjectAgentPolicySaveFailure(new ProjectAgentPolicyApiError(409, 'changed'))).toEqual({ kind: 'conflict' })
    expect(readProjectAgentPolicySaveFailure(new ProjectAgentPolicyApiError(403, 'refused'))).toEqual({ kind: 'forbidden' })
    expect(readProjectAgentPolicySaveFailure(new ProjectAgentPolicyApiError(400, 'bad runtime')))
      .toEqual({ kind: 'invalid', message: 'bad runtime' })
    expect(readProjectAgentPolicySaveFailure(new ProjectAgentPolicyApiError(502, 'broken'))).toEqual({ kind: 'error' })
    expect(readProjectAgentPolicySaveFailure(new Error('offline'))).toEqual({ kind: 'error' })
  })

  test('keeps the request context only when the save may have reached the server', () => {
    expect(shouldRetainProjectAgentPolicySaveContext(new Error('offline'))).toBe(true)
    expect(shouldRetainProjectAgentPolicySaveContext(new ProjectAgentPolicyApiError(503, 'retry'))).toBe(true)
    expect(shouldRetainProjectAgentPolicySaveContext(new ProjectAgentPolicyApiError(409, 'changed'))).toBe(false)
  })
})

describe('Project agent policy form', () => {
  test('ticks and unticks runtimes, keeping the contract order', () => {
    const draft = createProjectAgentPolicyDraft({ ...projectAgentPolicyFixture, allowedRuntimes: ['codex'] })
    const withClaude = toggleProjectAgentRuntime(draft, 'claude-code', true)
    expect(withClaude.allowedRuntimes).toEqual(['claude-code', 'codex'])
    // Ticking a runtime that is already allowed changes nothing.
    expect(toggleProjectAgentRuntime(withClaude, 'codex', true).allowedRuntimes).toEqual(['claude-code', 'codex'])
    expect(toggleProjectAgentRuntime(withClaude, 'codex', false).allowedRuntimes).toEqual(['claude-code'])
    expect(toggleProjectAgentRuntime(draft, 'codex', false).allowedRuntimes).toEqual([])
  })

  test('lists every runtime with its label and state', () => {
    const options = listProjectAgentRuntimeOptions({ allowedRuntimes: ['kiro'] })
    expect(options.map((option) => option.runtime)).toEqual(['claude-code', 'codex', 'kiro', 'other'])
    expect(options.filter((option) => option.allowed).map((option) => option.runtime)).toEqual(['kiro'])
    expect(options.map((option) => t(option.labelKey))).toEqual(['Claude Code', 'Codex', 'Kiro', 'Other'])
  })

  test('reports a changed draft and builds a revision-fenced save', () => {
    const draft = createProjectAgentPolicyDraft(projectAgentPolicyFixture)
    expect(isProjectAgentPolicyDraftChanged(projectAgentPolicyFixture, draft)).toBe(false)
    const narrowed = toggleProjectAgentRuntime(draft, 'claude-code', false)
    expect(isProjectAgentPolicyDraftChanged(projectAgentPolicyFixture, narrowed)).toBe(true)
    expect(createUpdateProjectAgentPolicyRequest(narrowed, projectAgentPolicyFixture.revision))
      .toEqual({ expectedRevision: 3, allowedRuntimes: ['codex'] })
    // An empty allowlist is a save that allows every runtime.
    expect(createUpdateProjectAgentPolicyRequest({ allowedRuntimes: [] }, 0))
      .toEqual({ expectedRevision: 0, allowedRuntimes: [] })
  })

  test('shows a failed recent-runs read even when earlier runs are kept', () => {
    expect(readProjectAgentActivityState({ data: projectAgentActivityRunsFixture, error: new Error('502') })).toBe('error')
    expect(readProjectAgentActivityState({ data: undefined, error: new Error('502') })).toBe('error')
    expect(readProjectAgentActivityState({ data: projectAgentActivityRunsFixture, error: undefined })).toBe('ready')
    expect(readProjectAgentActivityState({ data: undefined, error: undefined })).toBe('loading')
  })

  test('groups recent runs by runtime, newest finish first', () => {
    expect(summarizeProjectAgentActivity(projectAgentActivityRunsFixture)).toEqual([
      {
        runtime: 'claude-code',
        labelKey: 'projectAgentPolicy.runtime.claudeCode',
        agentNames: ['Claude Code'],
        lastFinishedAt: '2026-11-30T11:15:00.000Z',
        runCount: 1,
      },
      {
        runtime: 'codex',
        labelKey: 'projectAgentPolicy.runtime.codex',
        agentNames: ['Codex', 'Codex nightly'],
        lastFinishedAt: '2026-11-29T09:00:00.000Z',
        runCount: 2,
      },
    ])
    // A run that has not finished carries no finish time and is left out.
    expect(summarizeProjectAgentActivity([{ ...projectAgentActivityRunsFixture[0]!, finishedAt: undefined }])).toEqual([])
  })
})

describe('Project agent policy panel', () => {
  test('shows the ticked runtimes with a save action for a Project manager', () => {
    const markup = renderPanel({ isDirty: true })
    expect(markup).toContain('Allowed runtimes')
    expect(markup).toContain('Revision 3')
    expect(markup).toContain('project-agent-policy-save')
    // Claude Code and Codex are ticked; Kiro is not.
    expect(markup).toContain('checked="" value="claude-code"')
    expect(markup).toContain('checked="" value="codex"')
    expect(markup).toContain('type="checkbox" value="kiro"')
    expect(markup).not.toContain('checked="" value="kiro"')
    expect(markup).not.toContain('Every runtime is allowed')
    expect(markup).toContain('Runs: 2')
    expect(markup).toContain('Codex, Codex nightly')
    expect(markup).toContain('Last finished')
  })

  test('labels the activity as partial when the history read stopped at its bounds', () => {
    expect(renderPanel({ activityPartial: true })).toContain('the numbers may be lower')
    const empty = renderPanel({ activityPartial: true, activityRows: [] })
    expect(empty).toContain('there may have been Agent Runs')
    expect(empty).not.toContain('No Agent Run')
    expect(renderPanel()).not.toContain('the numbers may be lower')
  })

  test('names an empty allowlist as allowing every runtime', () => {
    expect(renderPanel({ draft: { allowedRuntimes: [] } })).toContain('Every runtime is allowed')
  })

  test('hides the save action and explains the refusal for a reader', () => {
    const markup = renderPanel({ policy: { ...projectAgentPolicyFixture, canEdit: false }, readOnly: true })
    expect(markup).toContain('Only Project managers can change this.')
    expect(markup).not.toContain('project-agent-policy-save')
  })

  test('blocks the save and offers a reload after a conflict', () => {
    const markup = renderPanel({ hasRevisionConflict: true, isDirty: true })
    expect(markup).toContain('The policy changed elsewhere.')
    expect(markup).toContain('Load again')
    expect(markup).toContain('disabled=""')
  })

  test('shows the loading and failed reads with a retry action', () => {
    expect(renderPanel({ draft: undefined, isLoading: true, policy: undefined }))
      .toContain('Loading this Project’s agent settings.')
    const failed = renderPanel({ draft: undefined, hasLoadError: true, policy: undefined })
    expect(failed).toContain('could not be loaded')
    expect(failed).toContain('Load again')
  })

  test('keeps the policy usable when the recent runs could not be read', () => {
    const markup = renderPanel({ activityState: 'error' })
    expect(markup).toContain('Recent Agent Runs could not be loaded.')
    expect(markup).toContain('Allowed runtimes')
  })

  test('names an empty activity period', () => {
    expect(renderPanel({ activityRows: [] })).toContain('No Agent Run finished in the last 30 days.')
  })
})

describe('Project agent policy section', () => {
  test('renders nothing and reads nothing without Software factory', () => {
    const requests: string[] = []
    globalThis.fetch = async (input: RequestInfo | URL) => {
      requests.push(String(input))
      return Response.json(projectAgentPolicyFixture)
    }
    const markup = renderToStaticMarkup(
      <ProjectAgentPolicySection
        accessToken="token"
        enabled={false}
        guardEnterpriseSession={async (request) => await request}
        locale="en"
        projectId="project-api"
        teamId="team-platform"
      />,
    )
    expect(markup).toBe('')
    expect(requests).toEqual([])
  })
})
