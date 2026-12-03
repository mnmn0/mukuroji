/** Outcome of the last attempt to save a Project's weekly report items. */
export type WeeklyReportFormSaveState =
  | {
    /** Nothing has been saved yet in this screen. */
    kind: 'idle'
  }
  | {
    /** The save is in flight, so the button is held. */
    kind: 'saving'
  }
  | {
    /** The items were saved. */
    kind: 'saved'
    /** First day of the week the saved version applies from. */
    effectiveFromWeek: string
  }
  | {
    /** Another manager saved first, so the screen must be read again. */
    kind: 'conflict'
  }
  | {
    /** The save failed for another reason. */
    kind: 'failed'
  }

/** Outcome of the last attempt to publish a weekly report template. */
export type WeeklyReportTemplateSaveState =
  | {
    /** Nothing has been published yet in this screen. */
    kind: 'idle'
  }
  | {
    /** The publish is in flight. */
    kind: 'saving'
  }
  | {
    /** The template was published. */
    kind: 'published'
    /** Name of the published version. */
    name: string
    /** Version number the publish produced. */
    version: number
  }
  | {
    /** Another administrator published first, so the list must be read again. */
    kind: 'conflict'
  }
  | {
    /** The publish failed for another reason. */
    kind: 'failed'
  }
