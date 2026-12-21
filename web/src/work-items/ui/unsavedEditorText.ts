/** Saved title and description that a Work Item editor started from. */
export type SavedEditorText = {
  /** Saved title, as the title input shows it. */
  title: string
  /** Saved description; empty when the Work Item has none. */
  description: string
}

/**
 * Tells whether the editor form shows a title or description other than the saved one, so a check of
 * the text (ADR 0148) is never recorded for text the person changed but did not save.
 *
 * @param formId - ID of the editor form the title and description controls belong to.
 * @param saved - Saved title and description.
 * @returns Whether either control holds an unsaved edit; a missing control counts as unchanged.
 */
export function hasUnsavedEditorText(formId: string, saved: SavedEditorText): boolean {
  const form = document.getElementById(formId)
  if (!(form instanceof HTMLFormElement)) return false
  return readControlChanged(form, 'title', saved.title) || readControlChanged(form, 'description', saved.description)
}

/**
 * Compares one text control of a form with its saved value.
 *
 * @param form - Editor form.
 * @param name - Control name.
 * @param saved - Saved value.
 * @returns Whether the control holds something other than the saved value.
 */
function readControlChanged(form: HTMLFormElement, name: string, saved: string): boolean {
  const control = form.elements.namedItem(name)
  if (!(control instanceof HTMLInputElement) && !(control instanceof HTMLTextAreaElement)) return false
  // A textarea reports line breaks as LF, so a saved CRLF or CR must not read as an edit.
  return control.value !== saved.replace(/\r\n?/gu, '\n')
}
