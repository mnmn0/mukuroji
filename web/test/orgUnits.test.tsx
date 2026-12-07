import { afterEach, describe, expect, test } from 'bun:test'
import type { OrgStructure } from '@mukuroji/contracts'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ProjectDirectoryTeam } from '../src/projects/api'
import { ProjectDirectoryApiError } from '../src/projects/api/errors'
import {
  addOrgUnit,
  assignTeamToOrgUnit,
  listOrgUnitParentCandidates,
  listOrgUnitTreeRows,
  moveOrgUnit,
  removeOrgUnit,
  renameOrgUnit,
  type OrgStructureDraft,
} from '../src/projects/model/orgStructure'
import { readOrgStructureForDisplay } from '../src/projects/queries/useOrgStructure'
import { OrgStructurePanel } from '../src/projects/ui/OrgStructurePanel'
import { OrgUnitScopesUnavailableNotice } from '../src/security/ui/OrgUnitScopesUnavailableNotice'
import { createWorkspaceSecurityScopeOptions } from '../src/security/model/workspaceSecurityScopes'
import { createTranslator } from '../src/shared/i18n/i18n'

/** Sales with East below it, and a separate Engineering unit. */
const structure: OrgStructure = {
  orgUnits: [
    { id: 'sales', name: 'Sales' },
    { id: 'east', name: 'East', parentId: 'sales' },
    { id: 'eng', name: 'Engineering' },
  ],
  teamAssignments: [
    { teamId: 'sales-hq', orgUnitId: 'sales' },
    { teamId: 'east-team', orgUnitId: 'east' },
    { teamId: 'core', orgUnitId: 'eng' },
  ],
  revision: 3,
}

const draft: OrgStructureDraft = { orgUnits: structure.orgUnits, teamAssignments: structure.teamAssignments }

const teams: ProjectDirectoryTeam[] = [
  { id: 'sales-hq', name: 'Sales HQ', projects: [{ id: 'crm', name: 'CRM' }] },
  { id: 'east-team', name: 'East Team', projects: [{ id: 'crm', name: 'CRM' }, { id: 'east-site', name: 'East site' }] },
  { id: 'core', name: 'Core', projects: [{ id: 'platform', name: 'Platform' }] },
  { id: 'misc', name: 'Misc', projects: [{ id: 'misc-ops', name: 'Misc ops' }] },
]

describe('OrgUnit structure draft', () => {
  test('lists the tree parents first and offers only parents outside the subtree', () => {
    expect(listOrgUnitTreeRows(structure.orgUnits).map((row) => `${row.depth}:${row.orgUnit.id}`)).toEqual(['0:sales', '1:east', '0:eng'])
    expect(listOrgUnitParentCandidates(structure.orgUnits, 'sales').map((orgUnit) => orgUnit.id)).toEqual(['eng'])
  })

  test('refuses a move into its own subtree and moves elsewhere', () => {
    expect(moveOrgUnit(draft, 'sales', 'east')).toBe(draft)
    const moved = moveOrgUnit(draft, 'east', undefined)
    expect(moved.orgUnits.find((orgUnit) => orgUnit.id === 'east')).toEqual({ id: 'east', name: 'East' })
    expect(moveOrgUnit(draft, 'eng', 'sales').orgUnits.find((orgUnit) => orgUnit.id === 'eng')?.parentId).toBe('sales')
  })

  test('removing an OrgUnit hands its children and Teams to its parent', () => {
    const removedChild = removeOrgUnit(draft, 'east')
    expect(removedChild.teamAssignments).toContainEqual({ teamId: 'east-team', orgUnitId: 'sales' })
    const removedTop = removeOrgUnit(draft, 'sales')
    expect(removedTop.orgUnits.find((orgUnit) => orgUnit.id === 'east')).toEqual({ id: 'east', name: 'East' })
    expect(removedTop.teamAssignments.some((assignment) => assignment.teamId === 'sales-hq')).toBe(false)
  })

  test('adds a removed parent\'s child at the top level instead of under the removed parent', () => {
    const withoutSales = removeOrgUnit(draft, 'sales')
    const added = addOrgUnit(withoutSales, { id: 'west', name: 'West', parentId: 'sales' })
    expect(added.orgUnits.at(-1)).toEqual({ id: 'west', name: 'West' })
    expect(addOrgUnit(withoutSales, { id: 'west', name: 'West', parentId: 'east' }).orgUnits.at(-1))
      .toEqual({ id: 'west', name: 'West', parentId: 'east' })
  })

  test('adds, renames, and reassigns', () => {
    const added = addOrgUnit(draft, { id: 'west', name: 'West', parentId: 'sales' })
    expect(renameOrgUnit(added, 'west', 'West 2').orgUnits.at(-1)?.name).toBe('West 2')
    const assigned = assignTeamToOrgUnit(added, 'core', 'west')
    expect(assigned.teamAssignments.filter((assignment) => assignment.teamId === 'core')).toEqual([{ teamId: 'core', orgUnitId: 'west' }])
    expect(assignTeamToOrgUnit(assigned, 'core', undefined).teamAssignments.some((assignment) => assignment.teamId === 'core')).toBe(false)
  })

  test('renders the editor with the Teams and their OrgUnits', () => {
    const html = renderToStaticMarkup(
      <OrgStructurePanel isSaving={false} structure={structure} t={createTranslator('en')} teams={teams} onSave={async () => true} />,
    )
    expect(html).toContain('data-testid="org-structure-units"')
    expect(html).toContain('Remove East')
    expect(html).toContain('Sales HQ')
  })

  test('locks every editing control while a save is in flight', () => {
    /**
     * Lists the opening tags of the panel's form controls.
     *
     * @param html - Rendered panel.
     * @returns Each input, select, and button tag.
     */
    const controls = (html: string) => html.match(/<(input|select|button)\b[^>]*>/g) ?? []
    const render = (isSaving: boolean) => renderToStaticMarkup(
      <OrgStructurePanel isSaving={isSaving} structure={structure} t={createTranslator('en')} teams={teams} onSave={async () => true} />,
    )

    const saving = controls(render(true))
    // Add form (name, parent, add), three OrgUnits (name, parent, remove), three Teams, and save.
    expect(saving).toHaveLength(3 + 3 * 3 + teams.length + 1)
    expect(saving.filter((tag) => !/\sdisabled=""/.test(tag))).toEqual([])
    expect(render(true)).toContain('aria-busy="true"')

    const idle = controls(render(false))
    // Idle, only the empty add form and the unchanged save stay disabled.
    expect(idle.filter((tag) => /\sdisabled=""/.test(tag))).toHaveLength(2)
  })
})

describe('OrgUnit structure read failures', () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  /**
   * Replaces fetch with one that answers every request with a status and JSON body.
   *
   * @param status - HTTP status.
   * @param body - JSON body.
   */
  function answerWith(status: number, body: unknown) {
    const fakeFetch: typeof fetch = async () => Response.json(body, { status })
    globalThis.fetch = fakeFetch
  }

  test('shows a refused reader no OrgUnits, but keeps session-policy, server, and network failures as errors', async () => {
    answerWith(403, { code: 'WorkspaceRoleDenied', message: 'Guests cannot read the OrgUnit structure.' })
    expect(await readOrgStructureForDisplay('token')).toEqual({ orgUnits: [], teamAssignments: [], revision: 0 })

    answerWith(503, { code: 'OrgStructureUnavailable', message: 'Unavailable' })
    await expect(readOrgStructureForDisplay('token')).rejects.toBeInstanceOf(ProjectDirectoryApiError)

    answerWith(403, { code: 'EnterpriseSessionIdleTimeout', message: 'Sign in again.' })
    await expect(readOrgStructureForDisplay('token')).rejects.toMatchObject({ status: 403, code: 'EnterpriseSessionIdleTimeout' })

    answerWith(403, { code: 'EnterpriseSessionIpDenied', message: 'Source IP is not allowed.' })
    await expect(readOrgStructureForDisplay('token')).rejects.toMatchObject({ status: 403, code: 'EnterpriseSessionIpDenied' })

    const failingFetch: typeof fetch = async () => {
      throw new TypeError('Failed to fetch')
    }
    globalThis.fetch = failingFetch
    await expect(readOrgStructureForDisplay('token')).rejects.toBeInstanceOf(TypeError)
  })

  test('reports session failures to the shared session guard, but not a refusal of the structure', async () => {
    const reported: unknown[] = []
    /**
     * Records the failure of a guarded request and rethrows it, like the Workspace session guard.
     *
     * @param request - Guarded request.
     * @returns The request's result.
     */
    const guard = async <Result,>(request: Promise<Result>): Promise<Result> => {
      try {
        return await request
      } catch (error) {
        reported.push(error)
        throw error
      }
    }

    answerWith(401, { code: 'Unauthorized', message: 'Sign in again.' })
    await expect(readOrgStructureForDisplay('token', guard)).rejects.toMatchObject({ status: 401 })
    answerWith(403, { code: 'EnterpriseSessionIpDenied', message: 'Source IP is not allowed.' })
    await expect(readOrgStructureForDisplay('token', guard)).rejects.toMatchObject({ code: 'EnterpriseSessionIpDenied' })
    expect(reported).toHaveLength(2)

    answerWith(403, { code: 'WorkspaceRoleDenied', message: 'Guests cannot read the OrgUnit structure.' })
    expect(await readOrgStructureForDisplay('token', guard)).toEqual({ orgUnits: [], teamAssignments: [], revision: 0 })
    expect(reported).toHaveLength(2)
  })

  test('tells an administrator that OrgUnits are missing from the scope choices', () => {
    const html = renderToStaticMarkup(<OrgUnitScopesUnavailableNotice locale="ja" onRetry={() => undefined} />)
    expect(html).toContain(createTranslator('ja')('security.scope.orgUnitsUnavailable'))
    expect(html).toContain(createTranslator('ja')('security.action.retryLoad'))
  })
})

test('offers OrgUnits as security scopes named by their path', () => {
  const options = createWorkspaceSecurityScopeOptions(teams, 'Workspace', structure.orgUnits)
  expect(options.filter((option) => option.type === 'org-unit').map((option) => option.name)).toEqual(['Sales', 'Sales / East', 'Engineering'])
  expect(createWorkspaceSecurityScopeOptions(teams, 'Workspace').some((option) => option.type === 'org-unit')).toBe(false)
})
