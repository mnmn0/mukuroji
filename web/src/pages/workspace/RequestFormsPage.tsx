import type { RequestForm } from '@mukuroji/contracts'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router'
import { createMutationRequestRunner } from '../../shared/api/mutationHeaders'
import { canManageWorkspaceStructure } from '../../auth/api'
import { useCurrentUser } from '../../auth/queries/useCurrentUser'
import { resolveEnterpriseSessionErrorsAction } from '../../auth/enterpriseSessionErrors'
import { clearAuthSession, getAuthSession } from '../../auth/session'
import {
  createTranslator,
  getInitialLocale,
  type Locale,
} from '../../shared/i18n/i18n'
import { type ProjectDirectoryTeam } from '../../projects/api'
import { useProjectDirectory } from '../../projects/queries/useProjectDirectory'
import { useTeamWorkItemConfigurations } from '../../work-items/queries/useWorkItemConfigurations'
import {
  createRequestForm,
  publishRequestForm,
  updateRequestForm,
} from '../../requests/api'
import {
  useRequestForm,
  useRequestFormManagementScopes,
  useRequestForms,
} from '../../requests/queries/useRequestIntakeQueries'
import { getRequestFormEditorInstanceKey } from '../../requests/model/editorState'
import { RequestFormBuilder } from '../../requests/ui/RequestFormBuilder'
import {
  createEmptyRequestFormDraftForScope,
  createRequestFormInput,
  normalizeRequestForm,
  persistAndPublishRequestForm,
  updateRequestFormInput,
  type RequestFormDraftModel,
} from '../../requests/model/requestForm'

const emptyTeams: ProjectDirectoryTeam[] = []
const emptyForms: RequestForm[] = []
const apiSWRConfig = {
  dedupingInterval: 5_000,
  shouldRetryOnError: false,
} as const

/**
 * Renders the request form list and builder inside the authenticated Workspace shell.
 * Submitted requests are handled on each Team's intake screen, so this page only manages forms.
 */
export function RequestFormsPage() {
  const location = useLocation()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const [session] = useState(() => getAuthSession())
  const [locale] = useState<Locale>(() => getInitialLocale())
  const [authenticatedApiError, setAuthenticatedApiError] = useState<unknown>()
  const handleAuthenticatedApiError = useCallback((error: unknown) => {
    setAuthenticatedApiError(() => error)
  }, [])
  const t = useMemo(() => createTranslator(locale), [locale])
  const accessToken = session?.accessToken
  const {
    data: user,
    error: currentUserError,
    isLoading: isCurrentUserLoading,
  } = useCurrentUser(accessToken)
  const {
    data: teams = emptyTeams,
    error: projectDirectoryError,
    isLoading: isProjectDirectoryLoading,
    mutate: mutateProjectDirectory,
  } = useProjectDirectory({
    accessToken,
    dedupingInterval: apiSWRConfig.dedupingInterval,
    enabled: Boolean(user && !currentUserError),
    locale,
  })
  const isWorkspaceStructureManager = canManageWorkspaceStructure(user)
  // A Team manager manages the forms scoped to their own Teams (ADR 0087).
  const {
    data: managementScopes,
    error: managementScopesError,
    isLoading: isManagementScopesLoading,
    mutate: mutateManagementScopes,
  } = useRequestFormManagementScopes(
    accessToken,
    Boolean(user) && !currentUserError && !isWorkspaceStructureManager,
  )
  const canManageWorkspaceForms = isWorkspaceStructureManager || managementScopes?.workspace === true
  const formTeams = useMemo(
    () => canManageWorkspaceForms
      ? teams
      : teams.filter((team) => managementScopes?.teamIds.includes(team.id) === true),
    [canManageWorkspaceForms, managementScopes, teams],
  )
  const canManageForms = canManageWorkspaceForms || formTeams.length > 0
  // A failed directory or scope read is not proof of missing permission: show the error and a retry instead.
  const isPermissionUnknown = !canManageForms && Boolean(
    projectDirectoryError || (!isWorkspaceStructureManager && managementScopesError),
  )
  const {
    data: forms = emptyForms,
    error: formsError,
    isLoading: isFormsLoading,
    mutate: mutateForms,
  } = useRequestForms(
    accessToken,
    Boolean(user && !currentUserError && canManageForms),
  )
  const selectedFormId = searchParams.get('formId') ?? forms[0]?.id
  const {
    data: selectedForm,
    error: selectedFormError,
    mutate: mutateSelectedForm,
  } = useRequestForm(
    accessToken,
    selectedFormId,
    canManageForms,
  )
  const currentUserErrorAction = resolveEnterpriseSessionErrorsAction(
    currentUserError,
    [
      projectDirectoryError,
      formsError,
      managementScopesError,
      selectedFormError,
      authenticatedApiError,
    ],
    `${location.pathname}${location.search}${location.hash}`,
  )
  const isLoading =
    !session ||
    isCurrentUserLoading ||
    Boolean(user && isProjectDirectoryLoading) ||
    Boolean(user && !isWorkspaceStructureManager && isManagementScopesLoading) ||
    Boolean(currentUserError && currentUserErrorAction?.kind !== 'stay')

  useEffect(() => {
    document.documentElement.lang = locale
    document.title = `${t('requests.forms.title')} | ${t('app.title')}`
  }, [locale, t])

  useEffect(() => {
    if (!session) navigate('/', { replace: true })
  }, [navigate, session])

  useEffect(() => {
    if (currentUserErrorAction?.redirectTo) {
      if (currentUserErrorAction.clearSession) {
        clearAuthSession()
      }
      navigate(currentUserErrorAction.redirectTo, { replace: true })
    }
  }, [
    currentUserErrorAction?.clearSession,
    currentUserErrorAction?.redirectTo,
    navigate,
  ])

  /**
   * Opens one form, or the empty editor for `new`, in the builder.
   *
   * @param formId - Form ID to open.
   */
  const selectForm = (formId: string) =>
    setSearchParams({ formId }, { replace: true })

  return (
    <>
      <header className="workbench-header flex-none px-[clamp(20px,3vw,34px)] py-4">
        <h1 className="workbench-title text-page-title">{t('requests.forms.title')}</h1>
      </header>

      {isLoading ? (
        <div className="grid min-h-0 flex-1 place-items-center text-sm font-semibold text-[var(--workbench-muted)]">{t('requests.loading')}</div>
      ) : currentUserErrorAction?.kind === 'stay' ? (
        <div className="min-h-0 flex-1 px-[clamp(20px,3vw,34px)] py-5">
          <p
            className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-fg-red-700"
            role="alert"
          >
            {t('requests.loadError')}
          </p>
        </div>
      ) : (
        <div className="min-h-0 flex-1 px-[clamp(20px,3vw,34px)] py-5">
          {managementScopesError ? (
            <div
              className="mb-5 flex flex-wrap items-center gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-fg-red-700"
              role="alert"
            >
              <span>{t('requests.forms.scopeLoadError')}</span>
              <button className="workbench-button-secondary min-h-11 px-3" type="button" onClick={() => void mutateManagementScopes()}>
                {t('requests.forms.scopeRetry')}
              </button>
            </div>
          ) : null}
          {projectDirectoryError ? (
            <div
              className="mb-5 flex flex-wrap items-center gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-fg-red-700"
              role="alert"
            >
              <span>{t('requests.forms.teamsLoadError')}</span>
              <button className="workbench-button-secondary min-h-11 px-3" type="button" onClick={() => void mutateProjectDirectory()}>
                {t('requests.forms.scopeRetry')}
              </button>
            </div>
          ) : null}

          {isPermissionUnknown ? null : !canManageForms ? (
            <div className="workbench-panel grid min-h-64 place-items-center p-8 text-sm font-semibold text-[var(--workbench-muted)]">
              {t('requests.forms.noPermission')}
            </div>
          ) : (
            <div className="grid grid-cols-[280px_minmax(0,1fr)] gap-5 max-[920px]:grid-cols-1">
              <section className="workbench-panel h-fit overflow-hidden">
                <div className="border-b border-[var(--workbench-border)] bg-[var(--workbench-surface-muted)] p-4">
                  <button className="workbench-button-primary min-h-11 w-full px-4" onClick={() => selectForm('new')} type="button">+ {t('requests.forms.new')}</button>
                </div>
                <div className="grid divide-y divide-[var(--workbench-border)]">
                  {isFormsLoading ? <p className="p-4 text-sm text-[var(--workbench-muted)]">{t('requests.loading')}</p> : null}
                  {forms.map((form) => (
                    <button
                      aria-pressed={selectedFormId === form.id}
                      className={`min-h-11 px-4 py-3 text-left ${selectedFormId === form.id ? 'bg-teal-50' : 'hover:bg-[var(--workbench-surface-muted)]'}`}
                      key={form.id}
                      onClick={() => selectForm(form.id)}
                      type="button"
                    >
                      <strong className="block truncate text-sm text-[var(--workbench-text)]">{form.name}</strong>
                      <span className="mt-1 block text-xs font-semibold uppercase text-[var(--workbench-muted)]">{t(`requests.formStatus.${form.status}`)} · v{form.currentPublishedVersion ?? 0}</span>
                    </button>
                  ))}
                </div>
                {formsError instanceof Error ? <p className="m-3 text-sm font-semibold text-fg-red-700" role="alert">{formsError.message}</p> : null}
              </section>

              {selectedFormId === 'new' || selectedForm ? (
                <RequestFormEditorContainer
                  accessToken={accessToken ?? ''}
                  initialForm={selectedFormId === 'new' ? undefined : selectedForm}
                  key={getRequestFormEditorInstanceKey(
                    selectedFormId === 'new' ? undefined : selectedForm,
                  )}
                  locale={locale}
                  onAuthenticatedApiError={handleAuthenticatedApiError}
                  allowWorkspaceScope={canManageWorkspaceForms}
                  teams={formTeams}
                  onCreated={(form) => {
                    void mutateForms()
                    selectForm(form.id)
                  }}
                  onUpdated={(form) => {
                    void mutateForms()
                    void mutateSelectedForm(form, { revalidate: false })
                  }}
                />
              ) : (
                <div className="workbench-panel grid min-h-64 place-items-center p-8 text-sm font-semibold text-[var(--workbench-muted)]">
                  {selectedFormError instanceof Error ? selectedFormError.message : t('requests.forms.empty')}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </>
  )
}

/**
 * Holds one form draft and saves or publishes it through the request form API.
 *
 * @param props - Access token, the form being edited, scope options, and change callbacks.
 * @returns The form builder bound to the draft.
 */
function RequestFormEditorContainer({
  accessToken,
  allowWorkspaceScope,
  initialForm,
  locale,
  onAuthenticatedApiError,
  onCreated,
  onUpdated,
  teams,
}: {
  /** Access token for the request form API. */
  accessToken: string
  /** Whether the editor offers the Workspace scope; a Team manager only sees their Teams. */
  allowWorkspaceScope: boolean
  /** Saved form to edit, or undefined for a new form. */
  initialForm?: RequestForm
  /** Viewer locale. */
  locale: Locale
  /** Reports authenticated API failures to the page session guard. */
  onAuthenticatedApiError: (error: unknown) => void
  /** Called after a new form is created. */
  onCreated: (form: RequestForm) => void
  /** Called after an existing form is saved or published. */
  onUpdated: (form: RequestForm) => void
  /** Teams the editor can scope and route the form to. */
  teams: ProjectDirectoryTeam[]
}) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const mutationRunner = useRef(createMutationRequestRunner()).current
  const [model, setModel] = useState<RequestFormDraftModel>(() =>
    initialForm
      ? normalizeRequestForm(initialForm)
      : createEmptyRequestFormDraftForScope(allowWorkspaceScope ? undefined : teams[0]?.id),
  )
  const [isSaving, setIsSaving] = useState(false)
  const [isPublishing, setIsPublishing] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string>()
  const canEdit = initialForm?.capabilities.canEdit ?? true
  const canPublish = initialForm?.capabilities.canPublish ?? false
  const routingTeamIds = useMemo(() => Array.from(new Set([
    model.routing.teamId,
    ...model.routing.rules.map((rule) => rule.target.teamId),
  ].filter(Boolean))), [model.routing.rules, model.routing.teamId])
  const { data: workItemConfigurationsResult } = useTeamWorkItemConfigurations(
    accessToken,
    'request-form-editor',
    routingTeamIds,
    routingTeamIds.length > 0,
  )
  const workItemConfigurationsByTeam = useMemo(() => Object.fromEntries(
    Object.entries(workItemConfigurationsResult?.configurationsByTeam ?? {})
      .map(([teamId, resolved]) => [teamId, resolved.configuration]),
  ), [workItemConfigurationsResult?.configurationsByTeam])

  useEffect(() => {
    for (const error of workItemConfigurationsResult?.errors ?? []) {
      onAuthenticatedApiError(error)
    }
  }, [onAuthenticatedApiError, workItemConfigurationsResult?.errors])

  /** Saves the draft, creating the form on first save. */
  const save = async () => {
    setIsSaving(true)
    setErrorMessage(undefined)
    try {
      if (initialForm) {
        const updated = await mutationRunner.run(
          `request-form:update:${initialForm.id}`,
          JSON.stringify(updateRequestFormInput(model)),
          (context) => updateRequestForm(
            initialForm.id,
            updateRequestFormInput(model),
            accessToken,
            context,
          ),
        )
        setModel(normalizeRequestForm(updated))
        onUpdated(updated)
      } else {
        const created = await mutationRunner.run(
          'request-form:create',
          JSON.stringify(createRequestFormInput(model)),
          (context) => createRequestForm(
            createRequestFormInput(model),
            accessToken,
            context,
          ),
        )
        setModel(normalizeRequestForm(created))
        onCreated(created)
      }
    } catch (error) {
      onAuthenticatedApiError(error)
      setErrorMessage(error instanceof Error ? error.message : t('requests.builder.saveError'))
      throw error
    } finally {
      setIsSaving(false)
    }
  }

  /** Saves pending edits and publishes a new immutable form version. */
  const publish = async () => {
    if (!initialForm && !model.id) return
    const formId = initialForm?.id ?? model.id
    setIsPublishing(true)
    setErrorMessage(undefined)
    try {
      const published = await persistAndPublishRequestForm(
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
          (context) => publishRequestForm(
            formId,
            { expectedRevision },
            accessToken,
            context,
          ),
        ),
        (persisted) => {
          setModel(normalizeRequestForm(persisted))
          onUpdated(persisted)
        },
      )
      setModel(normalizeRequestForm(published))
      onUpdated(published)
    } catch (error) {
      onAuthenticatedApiError(error)
      setErrorMessage(error instanceof Error ? error.message : t('requests.builder.publishError'))
      throw error
    } finally {
      setIsPublishing(false)
    }
  }

  return (
    <RequestFormBuilder
      canEdit={canEdit}
      canPublish={canPublish}
      errorMessage={errorMessage}
      isPublishing={isPublishing}
      isSaving={isSaving}
      locale={locale}
      allowWorkspaceScope={allowWorkspaceScope}
      model={model}
      teams={teams}
      workItemConfigurationsByTeam={workItemConfigurationsByTeam}
      onChange={setModel}
      onPublish={publish}
      onSave={save}
    />
  )
}
