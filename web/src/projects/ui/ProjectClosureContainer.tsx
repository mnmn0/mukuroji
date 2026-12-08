import type {
  CanonicalWorkItem,
  ProjectDecisionEntry,
  ProjectRaidEntry,
  ProjectRetrospective,
  ProjectRetrospectiveResponse,
  SaveProjectRetrospectiveRequest,
} from '@mukuroji/contracts'
import { useState } from 'react'
import type { MessageKey } from '../../shared/i18n/i18n'
import {
  addSavedUnfinished,
  createEmptyRetrospectiveLesson,
  countUnlistedUnfinished,
  createRetrospectiveForm,
  createRetrospectiveInput,
  draftRetrospectiveLessons,
  findMovedOutUnfinished,
  findRetrospectiveFormProblem,
  hasHiddenDecision,
  hasIncompleteLesson,
  hasRetrospectiveEntries,
  hasTooManyUnfinished,
  keepHiddenUnfinished,
  keepLockedUnfinished,
  mergeUnfinishedWorkItems,
  type RetrospectiveForm,
} from '../model/projectRetrospectiveForm'
import {
  ProjectClosureView,
  type ProjectClosureEvidenceOption,
  type ProjectClosureDestinationOption,
  type ProjectClosureMessage,
  type ProjectClosureViewProps,
} from './ProjectClosureView'

/** Data and actions the closure container needs from the page. */
export type ProjectClosureContainerProps = {
  /** Project display name. */
  projectName: string
  /** Whether the Project is already closed. */
  isClosed: boolean
  /** Whether the viewer may save the retrospective and close the Project. */
  canEdit: boolean
  /** Retrospective as first loaded; the form is built from it once. */
  initialRetrospective: ProjectRetrospective | null
  /** The Project's Work Items in this Team, or `undefined` when the caller cannot read them. */
  workItems: readonly CanonicalWorkItem[] | undefined
  /**
   * IDs of the Project's Work Items in this Team, archived ones included. Defaults to the IDs of
   * `workItems`; `undefined` when the caller cannot read them.
   */
  projectWorkItemIds?: ReadonlySet<string> | undefined
  /** Whether the last read of the Work Items failed while an earlier list is still shown. */
  workItemsStale?: boolean
  /** Whether the risk or decision log failed to load. */
  recordsUnavailable: boolean
  /** Whether both logs have loaded. */
  recordsLoaded: boolean
  /** Loads the records and Work Items again. */
  onReloadRecords: () => void
  /** Comma-separated charter tags as first loaded. */
  initialTags: string
  /** Risk log entries that lessons can be drafted from. */
  raidEntries: readonly ProjectRaidEntry[]
  /** Decision log entries that lessons can be drafted from. */
  decisions: readonly ProjectDecisionEntry[]
  /** Records a lesson can cite. */
  evidenceOptions: readonly ProjectClosureEvidenceOption[]
  /** Projects an unfinished Work Item can move to. */
  destinationOptions: readonly ProjectClosureDestinationOption[]
  /** Link back to the Project overview. */
  overviewHref: string
  /** Locale used to format the confirmation time. */
  locale: string
  /** Translator for the screen. */
  t: (key: MessageKey) => string
  /** Saves the retrospective and resolves with the stored response. */
  onSaveRetrospective: (request: SaveProjectRetrospectiveRequest) => Promise<ProjectRetrospectiveResponse>
  /** Charter revision the initial tags were read at. */
  initialCharterRevision: number
  /**
   * Saves the charter tags against the revision they were read at, so another manager's change
   * answers a conflict instead of being overwritten.
   */
  onSaveTags: (tags: string, charterRevision: number) => Promise<{ tags: string; charterRevision: number }>
  /**
   * Moves the Project to closed and resolves with the charter tags and revision it stored, or
   * `undefined` when the charter is not loaded and nothing was sent.
   */
  onClose: () => Promise<{ tags: string; charterRevision: number } | undefined>
  /**
   * Reads the stored retrospective and charter again, so a manager who lost a race can see the
   * latest revision and save on top of it.
   */
  onLoadLatest: () => Promise<{ retrospective: ProjectRetrospective | null; tags: string; charterRevision: number }>
  /** Tells whether a failed request lost a race with another change. */
  isConflict: (error: unknown) => boolean
}

/** The form and tags as they were last loaded or saved, to tell unsaved edits apart. */
type ClosureBaseline = {
  /** Retrospective the form was built from. */
  retrospective: ProjectRetrospective | null
  /** Serialized save body of that form. */
  form: string
  /** Comma-separated tags of that charter. */
  tags: string
}

/**
 * Builds the baseline of a freshly built form.
 *
 * @param retrospective - Stored retrospective, or null before the first save.
 * @param form - Form built from it.
 * @param tags - Stored charter tags.
 * @returns The baseline to compare edits with.
 */
function createBaseline(retrospective: ProjectRetrospective | null, form: RetrospectiveForm, tags: string): ClosureBaseline {
  return { retrospective, form: JSON.stringify(createRetrospectiveInput(form, false)), tags }
}

/**
 * Describes the stored retrospective for the status line.
 *
 * @param retrospective - Stored retrospective, or null before the first save.
 * @param locale - Locale used to format the confirmation time.
 * @returns The saved status shown above the form.
 */
function describeSavedStatus(retrospective: ProjectRetrospective | null, locale: string): ProjectClosureViewProps['savedStatus'] {
  if (!retrospective) return { kind: 'none' }
  if (retrospective.status === 'confirmed' && retrospective.confirmedBy && retrospective.confirmedAt) {
    return {
      kind: 'confirmed',
      by: retrospective.confirmedBy.displayName,
      at: new Date(retrospective.confirmedAt).toLocaleString(locale === 'en' ? 'en-US' : 'ja-JP'),
    }
  }
  return { kind: 'draft' }
}

/**
 * Holds the closure form state and connects it to the page's save and close actions (ADR 0130).
 * The page remounts it with a new key when the Team or Project changes, so the form is built once
 * from the first complete read and later revalidations never overwrite edits in progress.
 *
 * @param props - Loaded data and actions.
 * @returns The closure screen.
 */
export function ProjectClosureContainer(props: ProjectClosureContainerProps) {
  const { t } = props
  const [storedForm, setForm] = useState(() => createRetrospectiveForm(props.initialRetrospective, props.workItems))
  const [tags, setTags] = useState(props.initialTags)
  // A saved retrospective is the baseline as stored, so unfinished rows added from the current Work
  // Items count as unsaved changes. Before the first save only entries count (see `formChanged`), so
  // a Project with no retrospective can still be closed unconfirmed.
  const [baseline, setBaseline] = useState(() => createBaseline(
    props.initialRetrospective,
    props.initialRetrospective ? createRetrospectiveForm(props.initialRetrospective, undefined) : storedForm,
    props.initialTags,
  ))
  // Work Items that load or change after the form was built (a reload) are reconciled here, so
  // edits in progress stay; the changed rows count as unsaved changes until the next save.
  // A saved row whose Work Item left the Project shows its saved decision, because the server
  // refuses a change to it. An archived Work Item still belongs to the Project, so its row stays
  // changeable.
  // While the Work Items cannot be read, no row can be checked against the Project either, so
  // every row shown is locked the same way. Only saved rows are shown then. An edit made earlier on
  // a locked row is held back (not shown or saved) and closing waits for it, as for a hidden row.
  const lockedUnfinishedIds = props.workItems === undefined
    ? new Set((baseline.retrospective?.unfinishedWorkItems ?? []).map((item) => item.workItemId))
    : findMovedOutUnfinished(
        baseline.retrospective,
        props.projectWorkItemIds ?? new Set(props.workItems.map((workItem) => workItem.id)),
      )
  const form = keepLockedUnfinished(
    mergeUnfinishedWorkItems(storedForm, props.workItems, baseline.retrospective),
    baseline.retrospective,
    lockedUnfinishedIds,
  )
  const [charterRevision, setCharterRevision] = useState(props.initialCharterRevision)
  const [isBusy, setIsBusy] = useState(false)
  const [message, setMessage] = useState<ProjectClosureMessage>()
  // The latest stored state read after a conflict, shown until the next save so the manager can
  // compare it with the form before overwriting it.
  const [latest, setLatest] = useState<{ retrospective: ProjectRetrospective | null; tags: string }>()

  /**
   * Holds an edit made on the shown form without dropping the rows hidden while the Work Items
   * cannot be read.
   *
   * @param next - Form after the edit.
   */
  const updateForm = (next: RetrospectiveForm) => setForm(keepHiddenUnfinished(storedForm, form, next))

  // Before the first save the rows listed from the Work Items come and go with the Work Items (a
  // reload, or access lost), so only what the manager entered counts as a change. A decision on a
  // row hidden while the Work Items cannot be read still counts, saved retrospective or not, so
  // closing waits until it is saved once they can be read again, or the manager discards it.
  const hiddenDecision = hasHiddenDecision(storedForm, form)
  const formChanged = (baseline.retrospective
    ? JSON.stringify(createRetrospectiveInput(form, false)) !== baseline.form
    : hasRetrospectiveEntries(form)) || hiddenDecision
  const incompleteLesson = hasIncompleteLesson(form)
  const isDirty = formChanged || incompleteLesson || tags !== baseline.tags

  /**
   * Builds the failure message of a save, close, or reload. A conflict offers to load the latest
   * revision, since trying again on the revision read earlier fails the same way.
   *
   * @param error - Thrown error.
   * @param fallback - Message of any other failure.
   * @param conflict - Message of a conflict.
   * @returns The message to show.
   */
  const failure = (error: unknown, fallback: MessageKey, conflict: MessageKey): ProjectClosureMessage => props.isConflict(error)
    ? { kind: 'error', text: t(conflict), action: 'load-latest' }
    : { kind: 'error', text: t(fallback) }

  /** Saves the retrospective when it changed and then, when they changed, the charter tags. */
  const save = async (confirmed: boolean) => {
    setIsBusy(true)
    setMessage(undefined)
    try {
      let stored = baseline.retrospective
      // A retrospective saved as it is stored now is not sent again, so the tags alone can be saved
      // after their conflict without moving the retrospective to another revision.
      const unchanged = stored !== null && !formChanged && confirmed === (stored.status === 'confirmed')
      if (!unchanged) {
        try {
          const response = await props.onSaveRetrospective({
            expectedRevision: stored?.revision ?? 0,
            retrospective: createRetrospectiveInput(form, confirmed),
          })
          stored = response.retrospective
        } catch (error) {
          setMessage(failure(error, 'projects.closure.error.save', 'projects.closure.error.conflict'))
          return
        }
        // The stored retrospective becomes the baseline before the tags are saved, so a failed tag
        // save leaves the next attempt on the new revision instead of a false conflict.
        updateForm(createRetrospectiveForm(stored, props.workItems))
        setBaseline(createBaseline(stored, createRetrospectiveForm(stored, undefined), baseline.tags))
      }
      if (tags !== baseline.tags) {
        try {
          const saved = await props.onSaveTags(tags, charterRevision)
          setTags(saved.tags)
          setCharterRevision(saved.charterRevision)
          setBaseline(createBaseline(stored, createRetrospectiveForm(stored, undefined), saved.tags))
        } catch (error) {
          setMessage(failure(error, 'projects.closure.error.tags', 'projects.closure.error.tagsConflict'))
          return
        }
      }
      setLatest(undefined)
      // A resent request returns the retrospective as stored now, which another manager may have
      // changed since, so the notice follows the returned state rather than the request.
      setMessage({
        kind: 'success',
        text: t(stored?.status === 'confirmed' ? 'projects.closure.saved.confirmed' : 'projects.closure.saved.draft'),
      })
    } finally {
      setIsBusy(false)
    }
  }

  /**
   * Reads the latest retrospective and charter and makes them the baseline. The form and tags on
   * screen stay as typed, so the manager compares them with the latest state and saves on top of it.
   */
  const loadLatest = async () => {
    setIsBusy(true)
    setMessage(undefined)
    try {
      const loaded = await props.onLoadLatest()
      setBaseline(createBaseline(loaded.retrospective, createRetrospectiveForm(loaded.retrospective, undefined), loaded.tags))
      // Rows only the latest revision has join the form with their saved decisions, so saving the
      // form on top of it does not drop what the other manager decided for them.
      setForm(addSavedUnfinished(storedForm, loaded.retrospective))
      setCharterRevision(loaded.charterRevision)
      setLatest({ retrospective: loaded.retrospective, tags: loaded.tags })
      setMessage({
        kind: 'success',
        text: t('projects.closure.latestLoaded')
          .replace('{revision}', String(loaded.retrospective?.revision ?? 0))
          .replace('{tags}', loaded.tags),
      })
    } catch {
      setMessage({ kind: 'error', text: t('projects.closure.error.loadLatest'), action: 'load-latest' })
    } finally {
      setIsBusy(false)
    }
  }

  /** Moves the Project to closed. */
  const close = async () => {
    setIsBusy(true)
    setMessage(undefined)
    try {
      const closed = await props.onClose()
      // Nothing was sent when the charter is not loaded, so the Project is not reported as closed.
      if (!closed) {
        setMessage({ kind: 'error', text: t('projects.closure.error.close') })
        return
      }
      // Closing returns the charter as stored. Closing waits for saved edits, so the tags on screen
      // are replaced together with their revision; tags edited afterwards never overwrite a change
      // another manager made in between.
      setTags(closed.tags)
      setCharterRevision(closed.charterRevision)
      setBaseline({ ...baseline, tags: closed.tags })
      setMessage({ kind: 'success', text: t('projects.closure.closed') })
    } catch (error) {
      setMessage(failure(error, 'projects.closure.error.close', 'projects.closure.error.conflict'))
    } finally {
      setIsBusy(false)
    }
  }

  return (
    <ProjectClosureView
      canEdit={props.canEdit}
      destinationOptions={props.destinationOptions}
      evidenceOptions={props.evidenceOptions}
      form={form}
      hasHiddenDecision={hiddenDecision}
      hasIncompleteLesson={incompleteLesson}
      hasMissingDestination={findRetrospectiveFormProblem(form) === 'missing-destination'}
      hasTooManyUnfinished={hasTooManyUnfinished(form)}
      isBusy={isBusy}
      isClosed={props.isClosed}
      isDirty={isDirty}
      latestRetrospective={latest?.retrospective}
      latestTags={latest?.tags}
      message={message}
      overviewHref={props.overviewHref}
      projectName={props.projectName}
      recordsLoaded={props.recordsLoaded}
      recordsUnavailable={props.recordsUnavailable}
      unlistedUnfinishedCount={countUnlistedUnfinished(form, props.workItems)}
      workItemsUnavailable={props.workItems === undefined}
      lockedUnfinishedIds={lockedUnfinishedIds}
      workItemsStale={props.workItemsStale === true}
      onReloadRecords={props.onReloadRecords}
      savedStatus={describeSavedStatus(baseline.retrospective, props.locale)}
      t={t}
      tags={tags}
      onAddLesson={(kind) => updateForm({ ...form, lessons: [...form.lessons, createEmptyRetrospectiveLesson(kind)] })}
      onClose={() => void close()}
      onDraftFromRecords={() => updateForm({
        ...form,
        lessons: [...form.lessons, ...draftRetrospectiveLessons(form, props.raidEntries, props.decisions)],
      })}
      onDiscardHiddenDecisions={() => setForm(form)}
      onFormChange={updateForm}
      onLoadLatest={() => void loadLatest()}
      onSave={(confirmed) => void save(confirmed)}
      onTagsChange={setTags}
    />
  )
}
