import { expect, test } from 'bun:test'
import { formatLocalIsoDate } from '../src/features/precedents/model/precedentCopyStartDate'

test('formats the local calendar date, not the UTC one', () => {
  // 01:00 local time on December 12, whatever the time zone the test runs in.
  expect(formatLocalIsoDate(new Date(2026, 11, 12, 1, 0))).toBe('2026-12-12')
  expect(formatLocalIsoDate(new Date(2027, 0, 4, 23, 59))).toBe('2027-01-04')
})
