import {
  DEFAULT_WORKSPACE_TIME_ENTRY_CATEGORY_SETTINGS,
  DEFAULT_WORKSPACE_TIME_ZONE,
  isWeeklyReportDate,
  isWorkspaceWeekStartDay,
  type WorkspaceWeekStartDay,
} from '@mukuroji/contracts'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { useAvailabilityOutlookQuery } from '../../features/calendar-time-off/queries/useAvailabilityOutlookQuery'
import { AvailabilityOutlookFieldContainer } from '../../features/calendar-time-off/ui/AvailabilityOutlookFieldContainer'
import type { MyWeekAnswerDrafts } from '../../features/time-tracking/model/myWeekQuestions'
import { createWeekPeriod, resolveBrowserTimeZone, resolveWeekStart, shiftWeek } from '../../features/time-tracking/model/timePeriod'
import { useMyWeekReads } from '../../features/time-tracking/queries/useMyWeekReads'
import { MyTimeContainer } from '../../features/time-tracking/ui/MyTimeContainer'
import { useWorkspaceToday } from '../../features/time-tracking/ui/useNow'
import { TimeEntryCategoryContext } from '../../features/time-tracking/ui/timeEntryCategoryContext'
import { createTranslator } from '../../shared/i18n/i18n'
import { createMyTimePath, createTeamTimeTrackingPath, workspaceNavPaths } from '../../shared/routing/paths'
import { useWorkspaceCalendarSettings } from '../../workspace/queries/useWorkspaceCalendarSettings'
import { useWorkspaceTimeEntryCategories } from '../../workspace/queries/useWorkspaceTimeEntryCategories'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Reads the weekday of a `YYYY-MM-DD` date.
 *
 * @param date - Date from the URL.
 * @returns The weekday, 0 (Sunday) to 6, or undefined for a missing or invalid date.
 */
function readDateWeekday(date: string | undefined): WorkspaceWeekStartDay | undefined {
  if (!date || !isWeeklyReportDate(date)) return undefined
  const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay()
  return isWorkspaceWeekStartDay(weekday) ? weekday : undefined
}

/** Answers of a week nothing has been typed for, shared so the week's content sees a stable value. */
const noAnswerDrafts: MyWeekAnswerDrafts = {}

/**
 * Renders the member's own time and weekly report of one week across every Team.
 *
 * The week lives in the URL, so a reload, a shared link, or a notification opens the same week. A
 * week reopened from the past submissions keeps the day it started on when it was saved, even when
 * the Workspace has since moved its week start.
 *
 * @returns Page content inside the Workspace shell.
 */
export function MyTimePage() {
  const workspace = useWorkspaceRouteContext()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const enabled = workspace.canLoadWorkspaceData
  const accessToken = enabled ? workspace.accessToken : undefined
  const calendarSettings = useWorkspaceCalendarSettings(accessToken, enabled)
  const categories = useWorkspaceTimeEntryCategories(accessToken, enabled)
  // Until the Workspace categories load, saved entries are labelled with the built-in names, but no
  // indirect work is offered, since the Workspace may have retired some of them.
  const categorySettings = categories.settings ?? DEFAULT_WORKSPACE_TIME_ENTRY_CATEGORY_SETTINGS
  const workspaceWeekStartDay = calendarSettings.settings?.weekStartDay
  const requestedWeek = searchParams.get('week') ?? undefined
  const exactWeekDay = searchParams.get('exactWeek') === '1' ? readDateWeekday(requestedWeek) : undefined
  const weekStartDay = exactWeekDay ?? workspaceWeekStartDay
  const weekStart = resolveWeekStart(requestedWeek, undefined, weekStartDay)
  const isCurrentWeek = weekStart === resolveWeekStart(null, undefined, weekStartDay)
  // Answers go only once their week has started in the Workspace, which can differ from the browser.
  const workspaceToday = useWorkspaceToday(calendarSettings.settings?.timeZone ?? DEFAULT_WORKSPACE_TIME_ZONE)
  // Answers to the Project questions are kept per week above the week's content, which is rebuilt
  // for each week, so moving between weeks keeps them for this visit of the page (ADR 0140).
  const [answerDraftsByWeek, setAnswerDraftsByWeek] = useState<Readonly<Record<string, MyWeekAnswerDrafts>>>({})
  // Days are local to the browser, so the server splits time in the same time zone.
  const week = useMemo(
    () => ({ ...createWeekPeriod(weekStart, weekStartDay), timeZone: resolveBrowserTimeZone() }),
    [weekStart, weekStartDay],
  )
  // The week is laid out only once the Workspace week start is known.
  const reads = useMyWeekReads(accessToken, workspace.userKey, week, enabled && calendarSettings.settings !== undefined)
  // The report covers the week shown, so its outlook is the week after it.
  const outlookWeekStart = shiftWeek(weekStart, 1, weekStartDay)
  // Shares the field's request, so an expired Enterprise session there leads to signing in again.
  const outlook = useAvailabilityOutlookQuery(enabled && calendarSettings.settings ? accessToken : undefined, outlookWeekStart)

  useEffect(() => {
    document.title = `${t('timeTracking.myTime.title')} | ${t('app.title')}`
  }, [t])

  /**
   * Moves the week shown along the Workspace weeks; 0 returns to the current week.
   *
   * @param weeks - Weeks to move.
   */
  const moveWeek = (weeks: number) => {
    void navigate(
      createMyTimePath(weeks === 0 ? undefined : shiftWeek(weekStart, weeks, workspaceWeekStartDay)),
      { replace: true },
    )
  }

  return (
    <WorkspaceRouteContent sessionErrors={[calendarSettings.error, categories.error, outlook.error, ...reads.sessionErrors]}>
      <TimeEntryCategoryContext value={categorySettings}>
        {calendarSettings.settings ? (
          <>
            {categories.error && !categories.settings ? (
              <div className="mx-[clamp(16px,3vw,32px)] mt-4 flex flex-wrap items-center gap-3 rounded-lg border border-[var(--workbench-danger-border)] bg-[var(--workbench-danger-surface)] px-4 py-2 text-app-meta text-[var(--workbench-danger)]" role="alert">
                <span className="min-w-0 flex-1">{t('timeTracking.page.categoriesError')}</span>
                <button className="workbench-button-secondary min-h-[44px] px-3" onClick={categories.retry} type="button">
                  {t('timeTracking.page.calendarSettingsRetry')}
                </button>
              </div>
            ) : null}
            <MyTimeContainer
              accessToken={accessToken}
              answerDrafts={answerDraftsByWeek[weekStart] ?? noAnswerDrafts}
              backHref={workspaceNavPaths.home}
              createManageHref={(teamId) => createTeamTimeTrackingPath(teamId, 'team-weekly-reports', weekStart)}
              hasCategories={categories.settings !== undefined}
              hasWeekStarted={weekStart <= workspaceToday}
              isCurrentWeek={isCurrentWeek}
              key={weekStart}
              locale={workspace.locale}
              memberKey={workspace.userKey}
              onAnswerDraftChange={(key, inputs) => setAnswerDraftsByWeek((current) => ({
                ...current,
                [weekStart]: { ...current[weekStart], [key]: inputs },
              }))}
              onMoveWeek={moveWeek}
              onOpenWeek={(nextWeekStart) => {
                void navigate(createMyTimePath(nextWeekStart, true), { replace: true })
              }}
              reads={reads}
              {...(accessToken
                ? {
                  slots: {
                    nextWeekOutlook: (
                      <AvailabilityOutlookFieldContainer
                        accessToken={accessToken}
                        locale={workspace.locale}
                        weekStart={outlookWeekStart}
                      />
                    ),
                  },
                }
                : {})}
              teams={workspace.teams}
              week={week}
            />
          </>
        ) : calendarSettings.error ? (
          <div className="px-[clamp(16px,3vw,32px)] py-6">
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-[var(--workbench-danger-border)] bg-[var(--workbench-danger-surface)] px-4 py-2 text-app-meta text-[var(--workbench-danger)]" role="alert">
              <span className="min-w-0 flex-1">{t('timeTracking.page.calendarSettingsError')}</span>
              <button className="workbench-button-secondary min-h-[44px] px-3" onClick={calendarSettings.retry} type="button">
                {t('timeTracking.page.calendarSettingsRetry')}
              </button>
            </div>
          </div>
        ) : (
          <p className="px-[clamp(16px,3vw,32px)] py-6 text-app-meta text-[var(--workbench-muted)]" role="status">
            {t('timeTracking.page.calendarSettingsLoading')}
          </p>
        )}
      </TimeEntryCategoryContext>
    </WorkspaceRouteContent>
  )
}
