import { describe, expect, test } from 'bun:test'
import type { FocusItem, FocusQueueResponse, GitHubPullRequestSummary } from '@mukuroji/contracts'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { focusQueueResponseFixture } from '../src/features/focus-queue/fixtures'
import {
  countHomeAttention,
  createHomeFocusRow,
  createHomePullRequestRows,
  createHomeQueue,
  resolveHomeFocusIndex,
  splitHomeTasksByDue,
} from '../src/features/focus-queue/model/homeQueue'
import { HomeQueue, type HomeQueueProps } from '../src/features/focus-queue/ui/HomeQueue'
import { createTranslator } from '../src/shared/i18n/i18n'

/**
 * Returns the fixture items of one Focus section.
 *
 * @param section - Focus section.
 * @returns Items of the section.
 */
function itemsOf(section: string): FocusItem[] {
  return focusQueueResponseFixture.sections.find((group) => group.section === section)?.items ?? []
}

/**
 * Creates a pull request snapshot for Home rows.
 *
 * @param overrides - Fields that differ from an open, reviewable pull request.
 * @returns The snapshot.
 */
function createPullRequest(overrides: Partial<GitHubPullRequestSummary> = {}): GitHubPullRequestSummary {
  return {
    repositoryId: '1',
    repository: 'org/app',
    number: 7,
    title: 'Fix login',
    url: 'https://github.com/org/app/pull/7',
    state: 'open',
    draft: false,
    headRef: 'fix',
    baseRef: 'main',
    headSha: 'abc',
    mergeable: 'mergeable',
    reviewDecision: 'review-required',
    requestedReviewerLogins: [],
    requestedTeamSlugs: [],
    reviews: [],
    checks: { state: 'success', failedNames: [], total: 1 },
    teamId: 'core-team',
    section: 'open',
    createdAt: '2026-08-09T00:00:00.000Z',
    updatedAt: '2026-08-09T00:00:00.000Z',
    syncedAt: '2026-08-09T00:00:00.000Z',
    ...overrides,
  }
}

/**
 * Renders Home with no-op callbacks.
 *
 * @param response - Focus snapshot.
 * @param overrides - Props that differ from the defaults.
 * @returns Static markup.
 */
function renderHome(
  response: FocusQueueResponse | null = focusQueueResponseFixture,
  overrides: Partial<HomeQueueProps> = {},
): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <HomeQueue
        describeWorkItem={() => 'Core team · Refero'}
        isActionPending={() => false}
        locale="en"
        onComplete={() => Promise.resolve()}
        onDismissMutationError={() => undefined}
        onDismissSnoozeFeedback={() => undefined}
        onOpenItem={() => undefined}
        onOpenPath={() => undefined}
        onRetry={() => undefined}
        onSnooze={() => Promise.resolve()}
        onUndoSnooze={() => Promise.resolve()}
        onUpdatePolicy={() => Promise.resolve()}
        queue={createHomeQueue(response ?? undefined, {}, () => true)}
        resolveLaterUntil={() => '2026-08-10T00:00:00.000Z'}
        t={createTranslator('en')}
        {...(response ? { response } : {})}
        {...overrides}
      />
    </MemoryRouter>,
  )
}

describe('Home queue model', () => {
  test('puts Now items and waiting pull requests first and leaves completed work out', () => {
    const queue = createHomeQueue(
      focusQueueResponseFixture,
      { toReview: [createPullRequest()] },
      () => true,
    )

    expect(queue.attention.map((row) => row.kind)).toEqual(['focus', 'focus', 'pull-request'])
    expect(queue.attention.slice(0, 2).map((row) => row.kind === 'focus' ? row.item.id : '')).toEqual(
      itemsOf('now').map((item) => item.id),
    )
    expect(queue.mine.map((row) => row.item.id)).toEqual(itemsOf('next').map((item) => item.id))
    expect(queue.waitingOnOthers.map((row) => row.item.id)).toEqual(itemsOf('waiting').map((item) => item.id))
    expect(queue.snoozed.map((row) => row.item.id)).toEqual(itemsOf('snoozed').map((item) => item.id))
    const listed = [...queue.attention, ...queue.mine, ...queue.waitingOnOthers, ...queue.snoozed]
    for (const done of itemsOf('done')) {
      expect(listed.some((row) => row.kind === 'focus' && row.item.id === done.id)).toBe(false)
    }
    expect(countHomeAttention(focusQueueResponseFixture)).toBe(itemsOf('now').length)
    expect(countHomeAttention(undefined)).toBeUndefined()
  })

  test('answers people before finishing work, and opens only safe source paths', () => {
    const [blocked, mention] = itemsOf('now')
    if (!blocked || !mention) throw new Error('Expected two Now fixture items.')

    // The blocked item also has a review request, so the row asks for the review.
    expect(createHomeFocusRow(blocked, true)).toMatchObject({ action: 'review' })
    expect(createHomeFocusRow(mention, true)).toMatchObject({
      action: 'reply',
      sourcePath: '/projects/refero/issues?teamId=core-team&issueId=WI-202',
    })

    const quiet: FocusItem = { ...mention, signals: [] }
    expect(createHomeFocusRow(quiet, true).action).toBe('complete')
    expect(createHomeFocusRow(quiet, false).action).toBe('open')
    expect(createHomeFocusRow({ ...quiet, capabilities: { ...quiet.capabilities, complete: false } }, true).action)
      .toBe('open')

    const unsafe: FocusItem = {
      ...mention,
      signals: mention.signals.map((signal) => ({
        ...signal,
        source: { ...signal.source, deepLink: '//evil.example/steal' },
      })),
    }
    const unsafeRow = createHomeFocusRow(unsafe, true)
    expect(unsafeRow.action).toBe('complete')
    expect(unsafeRow.sourcePath).toBeUndefined()

    const hiddenSource: FocusItem = {
      ...mention,
      signals: mention.signals.map((signal) => ({ ...signal, permission: { canOpenSource: false } })),
    }
    expect(createHomeFocusRow(hiddenSource, true).action).toBe('complete')
  })

  test('lists own pull requests only when the member can act, and never drafts or closed ones', () => {
    const rows = createHomePullRequestRows({
      toReview: [
        createPullRequest({ number: 1 }),
        createPullRequest({ number: 2, draft: true }),
        createPullRequest({ number: 3, state: 'merged' }),
      ],
      created: [
        createPullRequest({ number: 4, reviewDecision: 'changes-requested', checks: { state: 'failure', failedNames: ['ci'], total: 1 } }),
        createPullRequest({ number: 5, checks: { state: 'failure', failedNames: ['ci'], total: 1 } }),
        createPullRequest({ number: 6, mergeable: 'conflicting' }),
        createPullRequest({ number: 7, section: 'ready-to-merge', reviewDecision: 'approved' }),
        createPullRequest({ number: 8 }),
        createPullRequest({ number: 9, draft: true, section: 'ready-to-merge' }),
      ],
    })

    expect(rows.map((row) => [row.pullRequest.number, row.reason])).toEqual([
      [1, 'review-requested'],
      [4, 'changes-requested'],
      [5, 'checks-failed'],
      [6, 'conflicting'],
      [7, 'ready-to-merge'],
    ])
  })

  test('keeps only reviews still requested from the member once their login is known', () => {
    const rows = createHomePullRequestRows({
      githubLogin: 'Octo',
      toReview: [
        createPullRequest({ number: 1, requestedReviewerLogins: ['octo'] }),
        createPullRequest({ number: 2, requestedReviewerLogins: [] }),
      ],
    })
    expect(rows.map((row) => row.pullRequest.number)).toEqual([1])
  })
})

/**
 * Copies a fixture Focus item with another due date and estimate.
 *
 * @param id - New item and Work Item ID.
 * @param dueDate - Due date, or an empty string.
 * @param plannedEffortMinutes - Estimate in minutes.
 * @returns The item.
 */
function createDueItem(id: string, dueDate: string, plannedEffortMinutes?: number): FocusItem {
  const base = itemsOf('next')[0] ?? itemsOf('now')[0]
  if (!base) throw new Error('Expected a fixture item.')
  return {
    ...base,
    id,
    section: 'next',
    workItem: {
      ...base.workItem,
      id,
      dueDate,
      schedule: plannedEffortMinutes === undefined
        ? { mode: 'unscheduled', calendarPolicy: base.workItem.schedule.calendarPolicy }
        : { mode: 'unscheduled', calendarPolicy: base.workItem.schedule.calendarPolicy, plannedEffortMinutes },
    },
  }
}

describe('Home tasks by due date', () => {
  // 2026-11-27 is a Friday, so the week ends on Sunday 2026-11-29.
  const rows = [
    createDueItem('late', '2026-11-25', 120),
    createDueItem('today', '2026-11-27', 30),
    createDueItem('sunday', '2026-11-29', 240),
    createDueItem('next-week', '2026-11-30', 60),
    createDueItem('no-due', ''),
  ].map((item) => createHomeFocusRow(item, true))

  test('splits tasks into due today, this week, and later on, and sums this week\'s estimate', () => {
    const buckets = splitHomeTasksByDue(rows, '2026-11-27')
    expect(buckets.today.map((row) => row.id)).toEqual(['late', 'today'])
    expect(buckets.week.map((row) => row.id)).toEqual(['sunday'])
    expect(buckets.later.map((row) => row.id)).toEqual(['next-week', 'no-due'])
    expect(buckets.weekEstimateMinutes).toBe(390)
  })

  test('shows the buckets with due labels and estimates', () => {
    const html = renderHome(focusQueueResponseFixture, {
      queue: { attention: [], mine: rows, waitingOnOthers: [], snoozed: [] },
      today: '2026-11-27',
    })
    expect(html).toContain('data-testid="home-mine-today"')
    expect(html).toContain('data-testid="home-mine-week"')
    expect(html).toContain('data-testid="home-mine-later"')
    expect(html).toContain('2 days late')
    expect(html).toContain('Due today')
    expect(html).toContain('Due 11/30')
    expect(html).toContain('4 h estimated')
    expect(html).toContain('6.5 h estimated this week')
  })
})

describe('Home queue view', () => {
  test('shows each group with why rows are there and the action that clears them', () => {
    const html = renderHome()

    expect(html).toContain('data-testid="home-group-attention"')
    expect(html).toContain('Waiting on you')
    expect(html).toContain('Your tasks')
    expect(html).toContain('Waiting on others')
    expect(html.indexOf('Waiting on you')).toBeLessThan(html.indexOf('Your tasks'))
    expect(html.indexOf('Your tasks')).toBeLessThan(html.indexOf('Waiting on others'))
    expect(html).toContain('Blocked · Overdue · Review request')
    expect(html).toContain('>Review<')
    expect(html).toContain('>Reply<')
    expect(html).toContain('Core team · Refero')
    // Contributed work is labeled; owned work is not, since Home is the member's own work.
    expect(html).toContain('Contributor')
    expect(html).not.toContain('>Owner<')
    // Status selects are gone from the rows; only the ranking rules keep form controls.
    expect(html.slice(0, html.indexOf('data-testid="home-policy"'))).not.toContain('<select')
    expect(html).toContain('data-testid="home-policy"')
  })

  test('shows a pull request row that opens GitHub in a new tab', () => {
    const html = renderHome(focusQueueResponseFixture, {
      queue: createHomeQueue(focusQueueResponseFixture, { toReview: [createPullRequest()] }, () => true),
    })

    expect(html).toContain('data-testid="home-pull-request-1-7"')
    expect(html).toContain('PR review requested')
    expect(html).toContain('href="https://github.com/org/app/pull/7"')
    expect(html).toContain('rel="noreferrer"')
  })

  test('lists health updates, update reviews, and Project log entries with the waiting work', () => {
    const response: FocusQueueResponse = {
      ...focusQueueResponseFixture,
      updateDeadlines: [{
        id: 'update-due:initiative:launch:2026-08-09T09%3A00%3A00.000Z',
        target: { type: 'initiative', entityId: 'launch' },
        title: 'Launch initiative',
        state: 'overdue',
        dueAt: '2026-08-09T09:00:00.000Z',
        deepLink: '/planning/portfolio?targetType=initiative&entityId=launch',
      }],
      updateReviews: [{
        id: 'update-review:team:core-team:3',
        target: { type: 'team', teamId: 'core-team' },
        title: 'Core team',
        version: 3,
        health: 'at-risk',
        summary: 'Hiring is behind plan.',
        authorMemberKey: 'lead@example.com',
        publishedAt: '2026-08-09T09:00:00.000Z',
        deepLink: '/planning/portfolio?targetType=team&teamId=core-team',
      }],
      projectLogEntries: [{
        id: 'project-log:core-team:refero:cr-1',
        teamId: 'core-team',
        projectId: 'refero',
        projectTitle: 'Refero',
        entryId: 'cr-1',
        kind: 'change-request',
        title: 'Add CSV export',
        severity: 'critical',
        reason: 'decision-pending',
        deepLink: '/projects/refero/issues?teamId=core-team&tab=permissions',
      }],
    }
    const html = renderHome(response)
    const attention = html.slice(html.indexOf('data-testid="home-group-attention"'), html.indexOf('data-testid="home-group-mine"'))

    expect(attention).toContain('Launch initiative')
    expect(attention).toContain('href="/planning/portfolio?targetType=initiative&amp;entityId=launch"')
    expect(attention).toContain('data-testid="focus-update-reviews"')
    expect(attention).toContain('Hiring is behind plan.')
    expect(attention).toContain('Add CSV export')
    expect(attention).toContain('href="/projects/refero/issues?teamId=core-team&amp;tab=permissions"')
  })

  test('says why waiting work cannot move and offers to bring snoozed work back', () => {
    const html = renderHome()
    const waiting = itemsOf('waiting')[0]
    if (!waiting) throw new Error('Expected a waiting fixture item.')

    const waitingRow = html.slice(html.indexOf(`data-testid="home-item-${waiting.workItem.teamId}-${waiting.workItem.id}"`))
    expect(waitingRow).toContain('Waiting for another member')
    // Waiting work only opens; the approval it waits for is someone else's.
    expect(waitingRow.slice(0, waitingRow.indexOf('</li>'))).toContain('>Open<')
    expect(html).not.toContain('>Approve<')
    expect(html).toContain('data-testid="home-group-snoozed"')
    expect(html).toContain('>Bring back<')
  })

  test('tells a conflict apart from other failures and offers Undo after a snooze', () => {
    expect(renderHome(focusQueueResponseFixture, { mutationError: 'conflict' }))
      .toContain('role="alert"')
    const conflict = renderHome(focusQueueResponseFixture, { mutationError: 'conflict' })
    const failure = renderHome(focusQueueResponseFixture, { mutationError: 'failure' })
    expect(conflict).not.toEqual(failure)

    const [item] = itemsOf('now')
    if (!item) throw new Error('Expected a Now fixture item.')
    const snoozed = renderHome(focusQueueResponseFixture, {
      snoozeFeedback: { item, snoozedUntil: '2026-08-10T00:00:00.000Z', previousSnoozedUntil: null },
    })
    expect(snoozed).toContain('>Undo<')
  })

  test('shows loading, retryable error, and empty states', () => {
    const loading = renderHome(null, { isLoading: true })
    expect(loading).toContain('role="status"')
    expect(loading).not.toContain('Nothing to work on')

    const loadingWithOthers = renderHome(null, {
      footer: <p data-testid="home-footer-probe">footer</p>,
      isLoading: true,
      queue: createHomeQueue(undefined, { toReview: [createPullRequest()] }, () => true),
    })
    expect(loadingWithOthers).toContain('data-testid="home-focus-loading"')
    expect(loadingWithOthers).toContain('home-footer-probe')
    expect(loadingWithOthers).toContain('home-group-attention')
    const failed = renderHome(null, { hasError: true })
    expect(failed).toContain('role="alert"')
    expect(failed).toContain('Reload')
    expect(failed).not.toContain('Nothing to work on')

    const failedWithOthers = renderHome(null, {
      footer: <p data-testid="home-footer-probe">footer</p>,
      hasError: true,
      queue: createHomeQueue(undefined, { toReview: [createPullRequest()] }, () => true),
    })
    expect(failedWithOthers).toContain('data-testid="home-focus-error"')
    expect(failedWithOthers).toContain('data-testid="home-group-attention"')
    expect(failedWithOthers).toContain('data-testid="home-footer-probe"')

    const empty: FocusQueueResponse = {
      ...focusQueueResponseFixture,
      sections: focusQueueResponseFixture.sections.map((group) => ({ ...group, items: [] })),
    }
    expect(renderHome(empty)).toContain('Nothing to work on')

    const staleEmpty = renderHome(empty, { hasError: true })
    expect(staleEmpty).toContain('data-testid="home-focus-refresh-error"')
    expect(staleEmpty).toContain('Reload')
    expect(staleEmpty).not.toContain('Nothing to work on')

    const stale = renderHome(focusQueueResponseFixture, { hasError: true })
    expect(stale).toContain('data-testid="home-focus-refresh-error"')
    expect(stale).not.toContain('data-testid="home-focus-error"')
    expect(stale).toContain('data-testid="home-group-mine"')
  })
})

describe('resolveHomeFocusIndex', () => {
  test('keeps focus at the acted-on position, or the last row when the list got shorter', () => {
    expect(resolveHomeFocusIndex(3, 1)).toBe(1)
    expect(resolveHomeFocusIndex(2, 2)).toBe(1)
    expect(resolveHomeFocusIndex(2, -1)).toBe(0)
    expect(resolveHomeFocusIndex(0, 0)).toBeUndefined()
  })
})
