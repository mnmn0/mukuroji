import type { MessageKey } from '../../shared/i18n/i18n'

/**
 * Translates a warning the analytics engine attached to a result.
 *
 * @param warning - English warning from the engine.
 * @param t - Localized message resolver.
 * @returns The localized warning, or the original text when it is not known.
 */
export function formatAnalyticsWarning(
  warning: string,
  t: (key: MessageKey) => string,
) {
  if (warning === 'No effective completions were recorded in this period.') {
    return t('analytics.warning.noCompletions')
  }
  if (warning === 'No cycle time samples are available.') {
    return t('analytics.warning.noCycleTime')
  }
  if (warning === 'No lead time samples are available.') {
    return t('analytics.warning.noLeadTime')
  }
  if (warning === 'No Project scope changes were recorded in this period.') {
    return t('analytics.warning.noScopeChanges')
  }
  if (warning === 'No SLA samples are available.') {
    return t('analytics.warning.noSlaSamples')
  }
  if (warning === 'No Milestones match this report scope.') {
    return t('analytics.warning.noMilestones')
  }
  if (warning === 'Milestone history is not available for this run.') {
    return t('analytics.warning.milestoneHistoryUnavailable')
  }
  if (warning === 'Cycle and Milestone membership is not available for this run.') {
    return t('analytics.warning.planningGroupsUnavailable')
  }
  if (warning === 'Agent Run usage is not available for this run.') {
    return t('analytics.warning.agentUsageUnavailable')
  }
  if (warning === 'No Agent Runs with usage finished in this period.') {
    return t('analytics.warning.noAgentUsage')
  }
  if (warning === 'No Agent Runs finished in this period.') {
    return t('analytics.warning.noAgentRuns')
  }
  if (warning === 'Work Item cost is not available for this run.') {
    return t('analytics.warning.workItemCostUnavailable')
  }
  if (warning === 'No Work Items were completed in this period.') {
    return t('analytics.warning.noCompletedWorkItems')
  }
  if (warning === 'The AI cost is in US dollars and is not added to this currency; see the Work Item AI cost.') {
    return t('analytics.warning.workItemAgentCostSeparate')
  }
  if (warning === 'Earned value is not available for this run.') {
    return t('analytics.warning.earnedValueUnavailable')
  }
  if (warning === 'Earned value uses the Work Items\' current progress, so it is measured only when the as-of time is within the last day.') {
    return t('analytics.warning.earnedValueAsOf')
  }
  if (warning === 'No Project you manage in this scope has a baseline with planned effort.') {
    return t('analytics.warning.noEarnedValue')
  }
  if (warning === 'Investment categories are not available for this run.') {
    return t('analytics.warning.investmentUnavailable')
  }
  if (warning === 'No time was recorded in this period by the Teams you manage.') {
    return t('analytics.warning.noInvestmentTime')
  }
  const otherCurrencies = /^Cost recorded in ([A-Z, ]+) was left out of the ([A-Z]+) cost\.$/u.exec(warning)
  if (otherCurrencies?.[1] && otherCurrencies[2]) {
    return t('analytics.warning.investmentOtherCurrency')
      .replace('{currencies}', otherCurrencies[1])
      .replace('{currency}', otherCurrencies[2])
  }
  const agentUsageWarnings = [
    [/^(\d+) Agent Run\(s\) whose cost you may not see were left out of the estimated cost\.$/u, 'analytics.warning.agentCostHidden'],
    [/^(\d+) Agent Run\(s\) reported no estimated cost and counted as zero\.$/u, 'analytics.warning.agentCostMissing'],
    [/^(\d+) Agent Run\(s\) had more usage than one read returns, so the total is a lower bound\.$/u, 'analytics.warning.agentUsageTruncated'],
    [/^(\d+) Agent Run\(s\) were left out because their Work Item has more runs or reports than one read returns\.$/u, 'analytics.warning.agentOutcomeUnknown'],
    [/^(\d+) Work Item\(s\) of Teams whose costs you may not see were left out\.$/u, 'analytics.warning.workItemCostHidden'],
    [/^(\d+) time entr\(ies\) recorded in another currency were left out\.$/u, 'analytics.warning.workItemCostOtherCurrency'],
    [/^(\d+) Work Item\(s\) had more Agent Runs or usage than one read returns, so their AI cost is a lower bound\.$/u, 'analytics.warning.workItemAgentCostTruncated'],
    [/^(\d+) Project\(s\) you do not manage were left out of the earned value\.$/u, 'analytics.warning.earnedValueUnmanaged'],
    [/^(\d+) Project\(s\) have no baseline with planned effort and were left out\.$/u, 'analytics.warning.earnedValueWithoutBaseline'],
    [/^(\d+) Team\(s\) you do not manage as a whole were left out\.$/u, 'analytics.warning.investmentUnmanaged'],
  ] as const satisfies readonly (readonly [RegExp, MessageKey])[]
  for (const [pattern, key] of agentUsageWarnings) {
    const count = pattern.exec(warning)?.[1]
    if (count) return t(key).replace('{count}', count)
  }
  const milestonesWithoutHistory = /^(\d+) Milestone\(s\) have no recorded date history; their current date is shown since creation\.$/u
    .exec(warning)
  if (milestonesWithoutHistory?.[1]) {
    return t('analytics.warning.milestonesWithoutHistory').replace('{count}', milestonesWithoutHistory[1])
  }
  const unestimatedCompletions = /^(\d+) completed Work Item\(s\) had no estimate and counted as zero effort\.$/u
    .exec(warning)
  if (unestimatedCompletions?.[1]) {
    return t('analytics.warning.unestimatedCompletions').replace(
      '{count}',
      unestimatedCompletions[1],
    )
  }
  const invalidDueDates = /^(\d+) Work Item due date value\(s\) were invalid and excluded\.$/u
    .exec(warning)
  if (invalidDueDates?.[1]) {
    return t('analytics.warning.invalidDueDates').replace(
      '{count}',
      invalidDueDates[1],
    )
  }
  return warning
}
