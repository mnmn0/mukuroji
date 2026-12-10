import type { RequestForm } from '@mukuroji/contracts'
import { useCallback, useRef, useState } from 'react'
import { createMutationRequestRunner } from '../../shared/api/mutationHeaders'
import { createRequestForm, publishRequestForm, updateRequestForm } from '../api'
import {
  createRequestFormInput,
  persistAndPublishRequestForm,
  updateRequestFormInput,
  type RequestFormDraftModel,
} from '../model/requestForm'

/** Save and publish actions of the request form editor, with their pending state. */
export type RequestFormEditorMutations = {
  /** Whether a save is in flight. */
  isSaving: boolean
  /** Whether a publish, including its preceding save, is in flight. */
  isPublishing: boolean
  /**
   * Saves the draft: updates the form when it has an ID, otherwise creates it.
   *
   * @param model - Draft to save.
   * @param formId - ID of the saved form, or undefined to create a new one.
   * @returns The saved form.
   */
  save: (model: RequestFormDraftModel, formId: string | undefined) => Promise<RequestForm>
  /**
   * Saves pending edits when the viewer can edit, then publishes a new form version.
   *
   * @param model - Draft to publish.
   * @param formId - ID of the saved form.
   * @param canEdit - Whether the viewer may save the draft before publishing.
   * @param onPersisted - Called with the saved form before it is published.
   * @returns The published form.
   */
  publish: (
    model: RequestFormDraftModel,
    formId: string,
    canEdit: boolean,
    onPersisted: (form: RequestForm) => void,
  ) => Promise<RequestForm>
}

/**
 * Saves and publishes request forms with stable idempotency keys, so a retried click does not
 * create a second form or version.
 *
 * @param accessToken - Workspace access token for the request form API.
 * @returns The save and publish actions and whether each is in flight.
 */
export function useRequestFormEditorMutations(accessToken: string): RequestFormEditorMutations {
  const mutationRunner = useRef(createMutationRequestRunner()).current
  const [isSaving, setIsSaving] = useState(false)
  const [isPublishing, setIsPublishing] = useState(false)

  const save = useCallback(async (model: RequestFormDraftModel, formId: string | undefined) => {
    setIsSaving(true)
    try {
      if (formId) {
        const input = updateRequestFormInput(model)
        return await mutationRunner.run(
          `request-form:update:${formId}`,
          JSON.stringify(input),
          (context) => updateRequestForm(formId, input, accessToken, context),
        )
      }
      const input = createRequestFormInput(model)
      return await mutationRunner.run(
        'request-form:create',
        JSON.stringify(input),
        (context) => createRequestForm(input, accessToken, context),
      )
    } finally {
      setIsSaving(false)
    }
  }, [accessToken, mutationRunner])

  const publish = useCallback(async (
    model: RequestFormDraftModel,
    formId: string,
    canEdit: boolean,
    onPersisted: (form: RequestForm) => void,
  ) => {
    setIsPublishing(true)
    try {
      return await persistAndPublishRequestForm(
        model,
        canEdit,
        (input) => mutationRunner.run(
          `request-form:update:${formId}`,
          JSON.stringify(input),
          (context) => updateRequestForm(formId, input, accessToken, context),
        ),
        (expectedRevision) => mutationRunner.run(
          `request-form:publish:${formId}`,
          String(expectedRevision),
          (context) => publishRequestForm(formId, { expectedRevision }, accessToken, context),
        ),
        onPersisted,
      )
    } finally {
      setIsPublishing(false)
    }
  }, [accessToken, mutationRunner])

  return { isPublishing, isSaving, publish, save }
}
