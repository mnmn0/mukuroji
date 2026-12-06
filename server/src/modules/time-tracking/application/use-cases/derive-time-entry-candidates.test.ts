import { expect, test } from 'bun:test'
import { deriveTimeEntryCandidates, type OwnWorkItemAction } from './derive-time-entry-candidates'

/**
 * Builds one action of the member.
 *
 * @param workItemId - Work Item acted on.
 * @param occurredAt - Instant of the action.
 * @param source - Kind of action.
 * @param teamId - Team of the Work Item.
 * @returns The action.
 */
function action(workItemId: string, occurredAt: string, source: OwnWorkItemAction['source'] = 'status', teamId = 'team-1'): OwnWorkItemAction {
  return { teamId, workItemId, occurredAt, source }
}

test('suggests the span between the first and last action of a day, rounded up to 30 minutes', () => {
  const candidates = deriveTimeEntryCandidates({
    timeZone: 'Asia/Tokyo',
    recorded: [],
    actions: [
      action('wi-1', '2026-11-30T01:00:00.000Z'),
      action('wi-1', '2026-11-30T02:10:00.000Z', 'comment'),
      action('wi-2', '2026-11-30T03:00:00.000Z', 'comment'),
    ],
  })

  expect(candidates.map(({ workItemId, date, minutes, sources }) => ({ workItemId, date, minutes, sources }))).toEqual([
    { workItemId: 'wi-1', date: '2026-11-30', minutes: 90, sources: ['status', 'comment'] },
    { workItemId: 'wi-2', date: '2026-11-30', minutes: 30, sources: ['comment'] },
  ])
})

test('splits days in the requested timezone and caps one Work Item at four hours', () => {
  const candidates = deriveTimeEntryCandidates({
    timeZone: 'Asia/Tokyo',
    recorded: [],
    actions: [
      // 2026-11-30 23:30 and 2026-12-01 08:00 in Tokyo.
      action('wi-1', '2026-11-30T14:30:00.000Z'),
      action('wi-1', '2026-11-30T23:00:00.000Z'),
      action('wi-1', '2026-12-01T08:00:00.000Z'),
    ],
  })

  expect(candidates.map(({ date, minutes }) => ({ date, minutes }))).toEqual([
    { date: '2026-11-30', minutes: 30 },
    { date: '2026-12-01', minutes: 240 },
  ])
})

test('skips a Work Item already recorded that day and fits the rest into the working day', () => {
  const candidates = deriveTimeEntryCandidates({
    timeZone: 'UTC',
    recorded: [
      { date: '2026-12-01', teamId: 'team-1', workItemId: 'wi-1', minutes: 120 },
      { date: '2026-12-01', teamId: 'team-2', minutes: 180 },
    ],
    actions: [
      action('wi-1', '2026-12-01T09:00:00.000Z'),
      action('wi-1', '2026-12-01T12:00:00.000Z'),
      action('wi-2', '2026-12-01T09:00:00.000Z'),
      action('wi-2', '2026-12-01T13:00:00.000Z'),
      action('wi-3', '2026-12-01T10:00:00.000Z'),
      action('wi-3', '2026-12-01T12:00:00.000Z'),
    ],
  })

  // 480 - 300 recorded leaves 180 for 240 + 120 suggested, so each keeps half, in 30-minute steps.
  expect(candidates.map(({ workItemId, minutes }) => ({ workItemId, minutes }))).toEqual([
    { workItemId: 'wi-2', minutes: 120 },
    { workItemId: 'wi-3', minutes: 60 },
  ])
})

test('suggests nothing on a day already full', () => {
  const candidates = deriveTimeEntryCandidates({
    timeZone: 'UTC',
    recorded: [{ date: '2026-12-01', teamId: 'team-1', minutes: 470 }],
    actions: [action('wi-1', '2026-12-01T09:00:00.000Z')],
  })

  expect(candidates).toEqual([])
})

test('gives the same Work Item and day the same identifier in every read, and a different one per Team', () => {
  const read = () => deriveTimeEntryCandidates({
    timeZone: 'UTC',
    recorded: [],
    actions: [action('wi-1', '2026-12-01T09:00:00.000Z'), action('wi-1', '2026-12-01T09:00:00.000Z', 'status', 'team-2')],
  })

  const [first, second] = read()
  expect(read().map((candidate) => candidate.id)).toEqual([first?.id, second?.id])
  expect(first?.id).not.toBe(second?.id)
  expect(first?.id).toMatch(/^tec_[0-9a-f]{32}$/u)
})
