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
  createEmptyRetrospectiveLesson,
  countUnlistedUnfinished,
  createRetrospectiveForm,
  createRetrospectiveInput,
  draftRetrospectiveLessons,
  findRetrospectiveFormProblem,
  keepHiddenUnfinished,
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
  /** Moves the Project to closed and resolves with the charter tags and revision it stored. */
  onClose: () => Promise<{ tags: string; charterRevision: number } | undefined>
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
  // Items count as unsaved changes. Before the first save the form as built is the baseline, so a
  // Project with no retrospective can still be closed unconfirmed.
  const [baseline, setBaseline] = useState(() => createBaseline(
    props.initialRetrospective,
    props.initialRetrospective ? createRetrospectiveForm(props.initialRetrospective, undefined) : storedForm,
    props.initialTags,
  ))
  // Work Items that load or change after the form was built (a reload) are reconciled here, so
  // edits in progress stay; the changed rows count as unsaved changes until the next save.
  const form = mergeUnfinishedWorkItems(storedForm, props.workItems, baseline.retrospective)
  const [charterRevision, setCharterRevision] = useState(props.initialCharterRevision)
  const [isBusy, setIsBusy] = useState(false)
  const [message, setMessage] = useState<ProjectClosureMessage>()

  /**
   * Holds an edit made on the shown form without dropping the rows hidden while the Work Items
   * cannot be read.
   *
   * @param next - Form after the edit.
   */
  const updateForm = (next: RetrospectiveForm) => setForm(keepHiddenUnfinished(storedForm, form, next))

  const isDirty = JSON.stringify(createRetrospectiveInput(form, false)) !== baseline.form || tags !== baseline.tags

  /** Saves the retrospective and, when they changed, the charter tags. */
  const save = async (confirmed: boolean) => {
    setIsBusy(true)
    setMessage(undefined)
    try {
      const response = await props.onSaveRetrospective({
        expectedRevision: baseline.retrospective?.revision ?? 0,
        retrospective: createRetrospectiveInput(form, confirmed),
      })
      // The stored retrospective becomes the baseline before the tags are saved, so a failed tag
      // save leaves the next attempt on the new revision instead of a false conflict.
      const nextForm = createRetrospectiveForm(response.retrospective, props.workItems)
      const savedForm = createRetrospectiveForm(response.retrospective, undefined)
      updateForm(nextForm)
      setBaseline(createBaseline(response.retrospective, savedForm, baseline.tags))
      if (tags !== baseline.tags) {
        const saved = await props.onSaveTags(tags, charterRevision)
        setTags(saved.tags)
        setCharterRevision(saved.charterRevision)
        setBaseline(createBaseline(response.retrospective, savedForm, saved.tags))
      }
      // A resent request returns the retrospective as stored now, which another manager may have
      // changed since, so the notice follows the returned state rather than the request.
      setMessage({
        kind: 'success',
        text: t(response.retrospective?.status === 'confirmed' ? 'projects.closure.saved.confirmed' : 'projects.closure.saved.draft'),
      })
    } catch (error) {
      setMessage({ kind: 'error', text: t(props.isConflict(error) ? 'projects.closure.error.conflict' : 'projects.closure.error.save') })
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
      // Closing returns the charter as stored. Closing waits for saved edits, so the tags on screen
      // are replaced together with their revision; tags edited afterwards never overwrite a change
      // another manager made in between.
      if (closed) {
        setTags(closed.tags)
        setCharterRevision(closed.charterRevision)
        setBaseline({ ...baseline, tags: closed.tags })
      }
      setMessage({ kind: 'success', text: t('projects.closure.closed') })
    } catch (error) {
      setMessage({ kind: 'error', text: t(props.isConflict(error) ? 'projects.closure.error.conflict' : 'projects.closure.error.close') })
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
      hasMissingDestination={findRetrospectiveFormProblem(form) === 'missing-destination'}
      isBusy={isBusy}
      isClosed={props.isClosed}
      isDirty={isDirty}
      message={message}
      overviewHref={props.overviewHref}
      projectName={props.projectName}
      recordsLoaded={props.recordsLoaded}
      recordsUnavailable={props.recordsUnavailable}
      unlistedUnfinishedCount={countUnlistedUnfinished(form, props.workItems)}
      workItemsUnavailable={props.workItems === undefined}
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
      onFormChange={updateForm}
      onSave={(confirmed) => void save(confirmed)}
      onTagsChange={setTags}
    />
  )
}
