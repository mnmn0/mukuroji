import { TIME_ENTRY_CANDIDATE_SOURCES, type TimeEntryCandidate } from '@mukuroji/contracts'
import { formatHours } from '../model/timePeriod'
import { interpolate, type TimeTrackingTranslator } from './timeTrackingText'

/**
 * Joins names into one phrase, such as "A, B and C".
 *
 * @param t - Translator.
 * @param names - Names in order.
 * @returns The phrase; empty when there are no names.
 */
export function joinNames(t: TimeTrackingTranslator, names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(t('timeTracking.myTime.list.separator'))}${t('timeTracking.myTime.list.last')}${names.at(-1) ?? ''}`
}

/**
 * Formats minutes as hours with a unit, such as "31.5 時間".
 *
 * @param t - Translator.
 * @param minutes - Minutes.
 * @returns Hours with one decimal and the unit.
 */
export function formatHoursText(t: TimeTrackingTranslator, minutes: number): string {
  return interpolate(t('timeTracking.myTime.hours'), { hours: formatHours(minutes) })
}

/**
 * Says what the candidates of a row were read from.
 *
 * @param t - Translator.
 * @param candidates - Candidates of the row.
 * @returns The phrase, or undefined when no known source is named.
 */
export function describeCandidateSources(t: TimeTrackingTranslator, candidates: readonly TimeEntryCandidate[]): string | undefined {
  const sources = TIME_ENTRY_CANDIDATE_SOURCES.filter((source) => candidates.some((candidate) => candidate.sources.includes(source)))
  if (sources.length > 1) return t('timeTracking.myTime.candidates.source.both')
  if (sources[0] === 'status') return t('timeTracking.myTime.candidates.source.status')
  if (sources[0] === 'comment') return t('timeTracking.myTime.candidates.source.comment')
  return undefined
}
