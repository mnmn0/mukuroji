import { afterEach, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { SWRConfig } from 'swr'
import type { ProjectDeliverable } from '@mukuroji/contracts'
import { getFileApprovalReviewers } from '../src/files/api/approvalReviewers'
import { loadAllFileApprovalReviewers } from '../src/files/queries/useFileApprovalReviewers'
import { getProjectDeliverables } from '../src/files/api/deliverables'
import {
  fileAnnotationFixtures,
  fileArtifactsControllerFixture,
  imageFileFixture,
  projectDeliverableFixtures,
  projectDeliverablesControllerFixture,
} from '../src/files/fixtures'
import { useFileArtifacts, type FileArtifactsController } from '../src/files/mutations/useFileArtifacts'
import {
  createProjectDeliverableKey,
  createProjectDeliverablesCsv,
} from '../src/files/model/projectDeliverables'
import { loadAllProjectDeliverables } from '../src/files/queries/useProjectDeliverables'
import { IssueArtifactsPanel } from '../src/files/ui/IssueArtifactsPanel'
import {
  ProjectDeliverablesPanel,
  type ProjectDeliverablesPanelProps,
} from '../src/files/ui/ProjectDeliverablesPanel'
import { collaborationWorkspaceMemberFixtures } from '../src/issues/fixtures'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

/**
 * Finds the one fixture row of a deliverable kind.
 *
 * @param kind - Deliverable kind to pick.
 * @returns The fixture row of that kind.
 */
function pickFixture<Kind extends ProjectDeliverable['kind']>(
  kind: Kind,
): Extract<ProjectDeliverable, { kind: Kind }> {
  const row = projectDeliverableFixtures.find((deliverable) => deliverable.kind === kind)
  if (!row) throw new Error(`No ${kind} deliverable fixture.`)
  return row
}

/**
 * Renders the deliverables panel inside a Router, because document version rows link to a route.
 *
 * @param controller - Deliverables list state and actions.
 * @returns The rendered markup.
 */
function renderDeliverablesPanel(controller: ProjectDeliverablesPanelProps['controller']) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <ProjectDeliverablesPanel
        controller={controller}
        exportFileName="refero-deliverables"
        locale="en"
        onDownloadCsv={() => undefined}
      />
    </MemoryRouter>,
  )
}

describe('Project deliverables', () => {
  test('requests a filtered page and rejects a malformed response', async () => {
    const urls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input))
      return new Response(JSON.stringify({ deliverables: projectDeliverableFixtures, nextCursor: 'next' }), {
        status: 200,
      })
    }) as typeof fetch

    const page = await getProjectDeliverables('core', 'project/1', 'token', {
      approval: 'unapproved',
      kind: 'all',
      unresolvedOnly: true,
      cursor: 'cursor-1',
    })
    await getProjectDeliverables('core', 'project/1', 'token', {
      approval: 'all',
      kind: 'pull-request',
      unresolvedOnly: false,
    })

    expect(urls).toEqual([
      '/api/teams/core/projects/project%2F1/deliverables?approval=unapproved&unresolvedOnly=true&cursor=cursor-1',
      '/api/teams/core/projects/project%2F1/deliverables?kind=pull-request',
    ])
    expect(page.nextCursor).toBe('next')
    expect(page.deliverables).toHaveLength(projectDeliverableFixtures.length)
    expect(page.deliverables.map((deliverable) => deliverable.kind))
      .toEqual(projectDeliverableFixtures.map((deliverable) => deliverable.kind))

    globalThis.fetch = (async () => new Response(JSON.stringify({ deliverables: [{ file: {} }] }))) as typeof fetch
    await expect(getProjectDeliverables('core', 'project-1', 'token', {
      approval: 'all',
      kind: 'all',
      unresolvedOnly: false,
    })).rejects.toMatchObject({ status: 502 })
  })

  test('reads approval reviewer candidates and rejects a malformed candidate', async () => {
    const urls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input))
      return new Response(JSON.stringify({
        reviewers: [
          { memberKey: 'sato@example.com', email: 'sato@example.com', name: '佐藤 花子' },
          { memberKey: 'suzuki@example.com', email: 'suzuki@example.com' },
        ],
        nextCursor: '100',
      }))
    }) as typeof fetch

    const candidates = await getFileApprovalReviewers({ kind: 'project', teamId: 'core', projectId: 'project/1' }, 'token')

    expect(urls).toEqual(['/api/teams/core/projects/project%2F1/approvals/reviewer-candidates'])
    // A Work Item's files read the candidates of that Work Item.
    await getFileApprovalReviewers({ kind: 'work-item', teamId: 'core', issueId: 'issue/1' }, 'token')
    expect(urls.at(-1)).toBe('/api/teams/core/issues/issue%2F1/approvals/reviewer-candidates')
    expect(candidates).toEqual({
      reviewers: [
        { memberKey: 'sato@example.com', email: 'sato@example.com', name: '佐藤 花子' },
        { memberKey: 'suzuki@example.com', email: 'suzuki@example.com' },
      ],
      nextCursor: '100',
    })

    // Every page is read, so a reviewer late in member-key order is still offered.
    const pageUrls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      pageUrls.push(String(input))
      const cursor = new URL(String(input), 'https://app.example.test').searchParams.get('cursor')
      return new Response(JSON.stringify(cursor
        ? { reviewers: [{ memberKey: 'zz-late@example.com', email: 'zz-late@example.com' }] }
        : { reviewers: [{ memberKey: 'sato@example.com', email: 'sato@example.com' }], nextCursor: '100' }))
    }) as typeof fetch
    expect((await loadAllFileApprovalReviewers({ kind: 'project', teamId: 'core', projectId: 'refero' }, 'token')).reviewers.map(({ memberKey }) => memberKey))
      .toEqual(['sato@example.com', 'zz-late@example.com'])
    expect(pageUrls).toEqual([
      '/api/teams/core/projects/refero/approvals/reviewer-candidates',
      '/api/teams/core/projects/refero/approvals/reviewer-candidates?cursor=100',
    ])
    globalThis.fetch = (async () => new Response(JSON.stringify({ reviewers: [], nextCursor: '100' }))) as typeof fetch
    await expect(loadAllFileApprovalReviewers({ kind: 'project', teamId: 'core', projectId: 'refero' }, 'token')).rejects.toThrow('repeated cursor')

    // A member list that changed between pages makes the reader start over from the first page.
    const restartUrls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      restartUrls.push(String(input))
      const cursor = new URL(String(input), 'https://app.example.test').searchParams.get('cursor')
      if (cursor && restartUrls.length === 2) {
        return new Response(JSON.stringify({ code: 'ReviewerCandidatesChanged', message: 'Changed.' }), { status: 409 })
      }
      return new Response(JSON.stringify(cursor
        ? { reviewers: [{ memberKey: 'zz-late@example.com', email: 'zz-late@example.com' }] }
        : { reviewers: [{ memberKey: 'sato@example.com', email: 'sato@example.com' }], nextCursor: '100.v2' }))
    }) as typeof fetch
    expect((await loadAllFileApprovalReviewers({ kind: 'project', teamId: 'core', projectId: 'refero' }, 'token')).reviewers.map(({ memberKey }) => memberKey))
      .toEqual(['sato@example.com', 'zz-late@example.com'])
    expect(restartUrls).toHaveLength(4)

    // A row without the member key the request would send fails the list instead of the request.
    globalThis.fetch = (async () => new Response(JSON.stringify({
      reviewers: [{ email: 'sato@example.com' }],
    }))) as typeof fetch
    await expect(getFileApprovalReviewers({ kind: 'project', teamId: 'core', projectId: 'refero' }, 'token'))
      .rejects.toMatchObject({ status: 502, code: 'InvalidApprovalReviewerCandidatesResponse' })

    // A member without file write access keeps the API status, so the shell can stay on the page.
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ code: 'FileWriteDenied', message: 'File write access is required.' }),
      { status: 403 },
    )) as typeof fetch
    await expect(getFileApprovalReviewers({ kind: 'project', teamId: 'core', projectId: 'refero' }, 'token'))
      .rejects.toMatchObject({ status: 403, code: 'FileWriteDenied' })
  })

  test('reads every page for the CSV export', async () => {
    const cursors: Array<string | null> = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const cursor = new URL(String(input), 'https://app.example.test').searchParams.get('cursor')
      cursors.push(cursor)
      return new Response(JSON.stringify(cursor
        ? { deliverables: projectDeliverableFixtures.slice(1) }
        : { deliverables: projectDeliverableFixtures.slice(0, 1), nextCursor: 'page-2' }))
    }) as typeof fetch

    const exported = await loadAllProjectDeliverables('core', 'refero', 'token', {
      approval: 'all',
      kind: 'all',
      unresolvedOnly: false,
    })

    expect(cursors).toEqual([null, 'page-2'])
    expect(exported.deliverables.map(createProjectDeliverableKey))
      .toEqual(projectDeliverableFixtures.map(createProjectDeliverableKey))
    expect(exported.isIncomplete).toBe(false)
  })

  test('marks the CSV export incomplete when any page reports a read bound', async () => {
    for (const flag of ['pinnedVersionsTruncated', 'pinnedVersionApprovalsTruncated', 'pullRequestsTruncated']) {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const cursor = new URL(String(input), 'https://app.example.test').searchParams.get('cursor')
        return new Response(JSON.stringify(cursor
          ? { deliverables: projectDeliverableFixtures.slice(1), [flag]: true }
          : { deliverables: projectDeliverableFixtures.slice(0, 1), nextCursor: 'page-2' }))
      }) as typeof fetch

      const exported = await loadAllProjectDeliverables('core', 'refero', 'token', {
        approval: 'all',
        kind: 'all',
        unresolvedOnly: false,
      })
      expect(exported.deliverables).toHaveLength(projectDeliverableFixtures.length)
      expect(exported.isIncomplete).toBe(true)
    }
  })

  test('rejects a page whose row lacks a field the list or the CSV reads', async () => {
    const [workItemRow, projectRow] = projectDeliverableFixtures
    const fileRow = pickFixture('file')
    const documentRow = pickFixture('document-version')
    const pullRequestRow = pickFixture('pull-request')
    const fileWithoutUpdatedAt = Object.fromEntries(
      Object.entries(fileRow.file).filter(([key]) => key !== 'updatedAt'),
    )
    const ownerWithoutTitle = Object.fromEntries(
      Object.entries(workItemRow!.owner).filter(([key]) => key !== 'title'),
    )
    const rowWithoutUpdatedAt = Object.fromEntries(
      Object.entries(fileRow).filter(([key]) => key !== 'updatedAt'),
    )
    const malformedRows: unknown[] = [
      { ...fileRow, kind: 'milestone' },
      rowWithoutUpdatedAt,
      { ...fileRow, milestoneId: '' },
      { ...fileRow, file: fileWithoutUpdatedAt },
      { ...fileRow, file: { ...fileRow.file, currentVersion: {} } },
      { ...fileRow, file: { ...fileRow.file, currentVersion: { ...fileRow.file.currentVersion, number: '1' } } },
      { ...fileRow, file: { ...fileRow.file, currentVersion: { ...fileRow.file.currentVersion, scanStatus: 'unknown' } } },
      { ...fileRow, owner: ownerWithoutTitle },
      { ...fileRow, owner: { ...workItemRow!.owner, issueId: undefined } },
      { ...projectRow, owner: { kind: 'project', teamId: 'core-team' } },
      { ...fileRow, approvalState: 'archived' },
      { ...fileRow, unresolvedAnnotationCount: -1 },
      { ...documentRow, versionId: '' },
      { ...documentRow, revision: 0 },
      { ...documentRow, pinnedAt: undefined },
      { ...documentRow, approvalState: 'archived' },
      { ...pullRequestRow, reportedAt: undefined },
      { ...pullRequestRow, status: { ...pullRequestRow.status, provider: 'bitbucket' } },
      { ...pullRequestRow, status: { ...pullRequestRow.status, number: 0 } },
      { ...pullRequestRow, status: { ...pullRequestRow.status, verification: 'stale' } },
      { ...pullRequestRow, status: { ...pullRequestRow.status, checkedAt: undefined } },
      {
        ...pullRequestRow,
        status: {
          ...pullRequestRow.status,
          pullRequest: { ...pullRequestRow.status.pullRequest, state: 'reopened' },
        },
      },
    ]
    for (const row of malformedRows) {
      globalThis.fetch = (async () => new Response(JSON.stringify({ deliverables: [projectRow, row] }))) as typeof fetch
      await expect(getProjectDeliverables('core', 'project-1', 'token', {
        approval: 'all',
        kind: 'all',
        unresolvedOnly: false,
      })).rejects.toMatchObject({ status: 502, code: 'InvalidDeliverableResponse' })
    }
  })

  test('reads a long continuation to its end and stops on a repeated cursor', async () => {
    const pageCount = 150
    let requests = 0
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requests += 1
      const cursor = new URL(String(input), 'https://app.example.test').searchParams.get('cursor')
      const index = cursor ? Number(cursor.replace('page-', '')) : 0
      return new Response(JSON.stringify(index + 1 < pageCount
        ? { deliverables: [], nextCursor: `page-${index + 1}` }
        : { deliverables: projectDeliverableFixtures.slice(0, 1) }))
    }) as typeof fetch

    const deliverables = await loadAllProjectDeliverables('core', 'refero', 'token', {
      approval: 'all',
      kind: 'all',
      unresolvedOnly: false,
    })
    expect(requests).toBe(pageCount)
    expect(deliverables.deliverables).toHaveLength(1)

    requests = 0
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requests += 1
      const cursor = new URL(String(input), 'https://app.example.test').searchParams.get('cursor')
      return new Response(JSON.stringify({ deliverables: [], nextCursor: cursor === 'page-1' ? 'page-2' : 'page-1' }))
    }) as typeof fetch
    await expect(loadAllProjectDeliverables('core', 'refero', 'token', {
      approval: 'all',
      kind: 'all',
      unresolvedOnly: false,
    })).rejects.toThrow('repeated cursor')
    expect(requests).toBe(3)
  })

  test('exports every kind in one sheet with spreadsheet-safe cells', () => {
    const blockedRow = projectDeliverableFixtures[2]!
    if (blockedRow.kind !== 'file') throw new Error('The third fixture is no file row.')
    const csv = createProjectDeliverablesCsv([
      ...projectDeliverableFixtures.slice(0, 2),
      { ...blockedRow, file: { ...blockedRow.file, name: '=cmd.mp4' } },
      ...projectDeliverableFixtures.slice(3),
    ], {
      headers: {
        kind: 'Kind',
        name: 'Deliverable',
        owner: 'Owner',
        version: 'Version',
        scan: 'Scan',
        approval: 'Approval',
        pullRequest: 'Pull request',
        annotations: 'Open',
        updatedAt: 'Updated',
      },
      kind: (kind) => kind,
      owner: (owner) => owner.kind === 'project' ? 'Project' : `${owner.key ?? ''}:${owner.title}`,
      scan: (status) => status,
      approval: (state) => state,
      pullRequest: (status) => status.verification === 'verified' && status.pullRequest
        ? status.pullRequest.state
        : 'unverified',
    })
    const lines = csv.trimEnd().split('\r\n')

    expect(lines[0])
      .toBe('"Kind","Deliverable","Owner","Version","Scan","Approval","Pull request","Open","Updated"')
    expect(lines[1]).toBe([
      '"file"',
      '"launch-hero.png"',
      '"CORE-12:初回オンボーディングの離脱要因を減らす"',
      '"v2"',
      '"available"',
      '"pending"',
      '""',
      '"1"',
      `"${imageFileFixture.updatedAt}"`,
    ].join(','))
    expect(lines[2]).toContain('"Project"')
    expect(lines[3]).toContain('"\'=cmd.mp4"')
    // A pinned Document version carries an approval but no scan, pull request state, or comments.
    expect(lines[4]).toBe([
      '"document-version"',
      '"初回オンボーディング設計書"',
      '"Project"',
      '"v1.0 承認版"',
      '""',
      '"approved"',
      '""',
      '""',
      '"2026-07-11T09:00:00.000Z"',
    ].join(','))
    // A pull request keeps its provider state and takes no approval of its own.
    expect(lines[5]).toBe([
      '"pull-request"',
      '"Add the onboarding survey"',
      '"CORE-12:初回オンボーディングの離脱要因を減らす"',
      '"#42"',
      '""',
      '""',
      '"merged"',
      '""',
      '"2026-07-10T04:30:00.000Z"',
    ].join(','))
  })

  test('shows every kind in one list, with its own state, link, and approved count', () => {
    const html = renderDeliverablesPanel(projectDeliverablesControllerFixture)
    const documentRow = pickFixture('document-version')
    const pullRequestRow = pickFixture('pull-request')

    expect(html).toContain('Deliverables')
    expect(html).toContain('CORE-12 初回オンボーディングの離脱要因を減らす')
    expect(html).toContain('project-plan.pdf')
    expect(html).toContain('Awaiting decision')
    expect(html).toContain('Not requested')
    expect(html).toContain('Not approved')
    expect(html).toContain('Load more')
    expect(html).toContain('Export CSV')

    // One row per deliverable, whatever its kind.
    for (const deliverable of projectDeliverableFixtures) {
      expect(html).toContain(`data-testid="deliverable-${createProjectDeliverableKey(deliverable)}"`)
    }
    expect(html).toContain('>Pinned version<')
    expect(html).toContain('>Pull request<')
    expect(html).toContain(documentRow.title)
    expect(html).toContain(`href="/documents/design-doc?context=versions&amp;versionId=${documentRow.versionId}"`)
    // A pull request keeps its provider state instead of an approval, and leaves Mukuroji.
    expect(html).toContain(`href="${pullRequestRow.status.url}"`)
    expect(html).toContain('target="_blank"')
    expect(html).toContain('>Merged<')
    // 2 of the 4 approvable rows are approved; the pull request is not counted.
    expect(html).toContain('data-testid="deliverables-approved-count"')
    expect(html).toContain('>2</span> / <span class="tabular-nums">4<')
    // Both filters are offered.
    expect(html).toContain('>Kind<')
    expect(html).toContain('<option value="document-version">Pinned version</option>')

    const emptyHtml = renderDeliverablesPanel({
      ...projectDeliverablesControllerFixture,
      deliverables: [],
      hasMore: false,
    })
    expect(emptyHtml).toContain('No deliverables match the filters.')
    expect(emptyHtml).not.toContain('Load more')
    expect(emptyHtml).not.toContain('data-testid="deliverables-approved-count"')

    // A page that matched nothing does not claim there is none while later pages remain.
    const emptyPageHtml = renderDeliverablesPanel({
      ...projectDeliverablesControllerFixture,
      deliverables: [],
      hasMore: true,
    })
    expect(emptyPageHtml).toContain('No deliverables match the filters in what has loaded so far.')
    expect(emptyPageHtml).not.toContain('No deliverables match the filters.')
    expect(emptyPageHtml).toContain('Load more')
  })

  test('offers a retry that keeps loaded rows and asks for a Team when none is chosen', () => {
    const failedHtml = renderDeliverablesPanel({
      ...projectDeliverablesControllerFixture,
      hasError: true,
      hasMore: false,
    })
    expect(failedHtml).toContain('project-plan.pdf')
    expect(failedHtml).toContain('Could not load deliverables.')
    expect(failedHtml).toContain('>Retry</button>')

    const unscopedHtml = renderDeliverablesPanel({
      ...projectDeliverablesControllerFixture,
      deliverables: [],
      hasMore: false,
      isScoped: false,
    })
    expect(unscopedHtml).toContain('Deliverables appear once the Team is known.')
    expect(unscopedHtml).not.toContain('No deliverables match the filters.')
  })

  test('says so when the server left pinned versions out of the page', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      deliverables: projectDeliverableFixtures,
      pinnedVersionsTruncated: true,
    }))) as typeof fetch

    const page = await getProjectDeliverables('core', 'refero', 'token', {
      approval: 'all',
      kind: 'all',
      unresolvedOnly: false,
    })
    expect(page.pinnedVersionsTruncated).toBe(true)

    const html = renderDeliverablesPanel({
      ...projectDeliverablesControllerFixture,
      hasMore: false,
      hasTruncatedPinnedVersions: true,
    })
    expect(html).toContain('data-testid="deliverables-pinned-versions-truncated"')
    expect(html).toContain('Some pinned versions are not shown')
    // A complete page says nothing about pinned versions.
    expect(renderDeliverablesPanel({ ...projectDeliverablesControllerFixture, hasMore: false }))
      .not.toContain('Some pinned versions are not shown')
  })

  test('says so when a Work Item has run reports the pull request read left unread', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      deliverables: projectDeliverableFixtures,
      pullRequestsTruncated: true,
    }))) as typeof fetch

    const page = await getProjectDeliverables('core', 'refero', 'token', {
      approval: 'all',
      kind: 'all',
      unresolvedOnly: false,
    })
    expect(page.pullRequestsTruncated).toBe(true)

    const html = renderDeliverablesPanel({
      ...projectDeliverablesControllerFixture,
      hasMore: false,
      hasTruncatedPullRequests: true,
    })
    expect(html).toContain('data-testid="deliverables-pull-requests-truncated"')
    expect(html).toContain('Some pull requests may not be shown')
    expect(renderDeliverablesPanel({ ...projectDeliverablesControllerFixture, hasMore: false }))
      .not.toContain('Some pull requests may not be shown')
  })

  test('says so when the approval of some pinned versions could not be checked', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      deliverables: projectDeliverableFixtures,
      pinnedVersionApprovalsTruncated: true,
    }))) as typeof fetch

    const page = await getProjectDeliverables('core', 'refero', 'token', {
      approval: 'all',
      kind: 'all',
      unresolvedOnly: false,
    })
    expect(page.pinnedVersionApprovalsTruncated).toBe(true)
    const html = renderDeliverablesPanel({
      ...projectDeliverablesControllerFixture,
      hasMore: false,
      hasTruncatedPinnedVersionApprovals: true,
    })
    expect(html).toContain('data-testid="deliverables-pinned-version-approvals-truncated"')
    expect(renderDeliverablesPanel({ ...projectDeliverablesControllerFixture, hasMore: false }))
      .not.toContain('could not be checked')
  })

  test('reloads the files and the deliverables after a new annotation', async () => {
    const requests: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      requests.push(`${method} ${String(input)}`)
      return new Response(JSON.stringify(method === 'POST'
        ? { annotation: fileAnnotationFixtures[0] }
        : { files: [], approvals: [], capabilities: { canUpload: true, canRequestApproval: true, canGrantGuestAccess: false } }))
    }) as typeof fetch
    let deliverableRefreshes = 0
    let controller: FileArtifactsController | undefined

    /** Captures the file controller of a Project scope. */
    function ControllerProbe() {
      controller = useFileArtifacts({
        accessToken: 'token',
        onRefreshed: () => {
          deliverableRefreshes += 1
        },
        scope: { kind: 'project', teamId: 'core', projectId: 'refero' },
      })
      return null
    }
    renderToStaticMarkup(
      <SWRConfig value={{ provider: () => new Map(), revalidateOnMount: false }}>
        <ControllerProbe />
      </SWRConfig>,
    )
    if (!controller) throw new Error('The file controller was not rendered.')

    const annotation = await controller.createAnnotation(imageFileFixture, imageFileFixture.currentVersion, {
      anchor: { kind: 'image', x: 0.5, y: 0.5 },
      bodyMarkdown: 'Check the contrast.',
    })

    expect(annotation?.id).toBe(fileAnnotationFixtures[0]!.id)
    expect(requests[0]).toStartWith('POST /api/teams/core/projects/refero/files/')
    // The file collection reload ends by reloading the deliverables list.
    expect(deliverableRefreshes).toBe(1)
  })

  test('treats an annotation that is already gone as deleted and reloads the lists', async () => {
    const requests: string[] = []
    let deleteStatus = 404
    let deleteCode = 'AnnotationNotFound'
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      requests.push(`${method} ${String(input)}`)
      if (method === 'DELETE') {
        return new Response(JSON.stringify({ code: deleteCode, message: 'gone' }), { status: deleteStatus })
      }
      return new Response(JSON.stringify(
        { files: [], approvals: [], capabilities: { canUpload: true, canRequestApproval: true, canGrantGuestAccess: false } },
      ))
    }) as typeof fetch
    let deliverableRefreshes = 0
    let controller: FileArtifactsController | undefined

    /** Captures the file controller of a Project scope. */
    function ControllerProbe() {
      controller = useFileArtifacts({
        accessToken: 'token',
        onRefreshed: () => {
          deliverableRefreshes += 1
        },
        scope: { kind: 'project', teamId: 'core', projectId: 'refero' },
      })
      return null
    }
    renderToStaticMarkup(
      <SWRConfig value={{ provider: () => new Map(), revalidateOnMount: false }}>
        <ControllerProbe />
      </SWRConfig>,
    )
    if (!controller) throw new Error('The file controller was not rendered.')

    const annotation = fileAnnotationFixtures[0]!
    expect(await controller.deleteAnnotation(imageFileFixture, imageFileFixture.currentVersion, annotation))
      .toBe(true)
    expect(requests).toEqual([
      `DELETE /api/teams/core/projects/refero/files/${imageFileFixture.id}/versions/${imageFileFixture.currentVersion.id}/annotations/${annotation.id}`,
    ])
    // The file collection reload ends by reloading the deliverables list.
    expect(deliverableRefreshes).toBe(1)

    // Another failure is still a failure and reloads nothing.
    deleteStatus = 403
    deleteCode = 'AnnotationDeleteDenied'
    const originalConsoleError = console.error
    console.error = () => undefined
    try {
      expect(await controller.deleteAnnotation(imageFileFixture, imageFileFixture.currentVersion, annotation))
        .toBe(false)
    } finally {
      console.error = originalConsoleError
    }
    expect(deliverableRefreshes).toBe(1)
  })

  test('shows open review comments on files and approval requests', () => {
    const html = renderToStaticMarkup(
      <IssueArtifactsPanel
        controller={{
          ...fileArtifactsControllerFixture,
          files: fileArtifactsControllerFixture.files.map((file, index) =>
            index === 0 ? { ...file, unresolvedAnnotationCount: 2 } : file
          ),
        }}
        currentMemberKey="demo@example.com"
        locale="en"
        members={collaborationWorkspaceMemberFixtures}
      />,
    )

    expect(html).toContain('2 open comments')
    expect(html).toContain('data-testid="approval-unresolved-approval-launch-hero"')
  })
})
