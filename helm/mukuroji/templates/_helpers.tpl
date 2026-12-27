{{/*
Base of every resource name. 48 characters leave room for the longest suffix, "-initialization":
the Job's name is also the value of its pods' job-name label, which holds 63 characters.
*/}}
{{- define "mukuroji.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 48 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 48 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{/* Labels that select pods. Call with (dict "root" $ "component" "api"). */}}
{{- define "mukuroji.selectorLabels" -}}
app.kubernetes.io/name: {{ .root.Chart.Name }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{- define "mukuroji.labels" -}}
{{ include "mukuroji.selectorLabels" . }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .root.Chart.Name .root.Chart.Version }}
{{- end -}}

{{- define "mukuroji.image" -}}
{{- if .digest -}}
{{ .repository }}@{{ .digest }}
{{- else -}}
{{ .repository }}:{{ .tag }}
{{- end -}}
{{- end -}}

{{/* Pod settings shared by every workload. */}}
{{- define "mukuroji.podSettings" -}}
{{- /* No pod calls the Kubernetes API. */ -}}
automountServiceAccountToken: false
enableServiceLinks: false
{{- /* Process 1 ignores SIGTERM until it installs a handler, so a pod stopped while it starts would
run until its grace period ends. With a shared namespace, process 1 is the pause container. */}}
shareProcessNamespace: true
securityContext:
  runAsNonRoot: true
  seccompProfile:
    type: RuntimeDefault
{{- with .Values.imagePullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.affinity }}
affinity:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{- define "mukuroji.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: [ALL]
{{- end -}}

{{/*
Environment of the server image. It is written into each pod instead of a ConfigMap, because the
initialization hook runs before the chart's own ConfigMaps exist and because a changed value then
restarts the pods. NODE_ENV is not set to production: production mode refuses the Floci endpoints.
AWS_REGION is Floci's region, which every client but S3 uses; the S3 clients take the region of
the object storage from MUKUROJI_OBJECT_STORAGE_REGION.
extraEnv may replace the settings in the dict below, but not PORT, which the probes and the
Services assume, nor AWS_ENDPOINT_URL_S3, which must stay the objectStorage.endpoint that the Web's
Content-Security-Policy allows, nor the two bucket names, which must stay the objectStorage buckets
that the operator protects with bucket policies, nor a name the chart sets from a Secret, fixes for
onprem, or sets for one upgrade from initialization.allowIncompatibleSchema.
*/}}
{{- define "mukuroji.serverEnv" -}}
{{- $reserved := list
  "PORT" "MUKUROJI_PLATFORM" "MUKUROJI_ONPREM_DYNAMODB" "MUKUROJI_LOCAL_AWS_RUNTIME" "MUKUROJI_POSTGRES_URL"
  "MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY" "ENTERPRISE_IDENTITY_TOKEN_HASH_SECRET" "PUBLIC_API_CURSOR_SECRET"
  "REQUEST_TOKEN_HASH_SECRET" "DEVELOPER_PLATFORM_SECRET_PROTECTOR_KEY" "DOCUMENT_PUBLIC_SHARE_TOKEN_SECRET"
  "CONNECTOR_SYNC_CURSOR_SIGNING_SECRET" "AI_ASSISTANCE_PROVIDER_CREDENTIAL_LOCAL_KEY"
  "AWS_ACCESS_KEY_ID" "AWS_SECRET_ACCESS_KEY" "AWS_ENDPOINT_URL_S3" "FILE_BUCKET_NAME" "WORK_ITEM_IMPORT_BUCKET_NAME"
  "MUKUROJI_ONPREM_ALLOW_INCOMPATIBLE_SCHEMA"
-}}
{{- range $name := keys .Values.extraEnv | sortAlpha -}}
{{- if has $name $reserved -}}
{{- fail (printf "extraEnv must not set %s: the chart sets it itself." $name) -}}
{{- end -}}
{{- end -}}
envFrom:
  - configMapRef:
      name: {{ .Values.floci.existingConfigMap }}
env:
  - name: MUKUROJI_PLATFORM
    value: onprem
  - name: MUKUROJI_ONPREM_DYNAMODB
    value: floci
  - name: MUKUROJI_LOCAL_AWS_RUNTIME
    value: floci
  - name: MUKUROJI_POSTGRES_URL
    valueFrom:
      secretKeyRef:
        name: {{ .Values.postgres.existingSecret }}
        key: {{ .Values.postgres.urlKey }}
  - name: MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY
    valueFrom:
      secretKeyRef:
        name: {{ .Values.application.existingSecret }}
        key: {{ .Values.application.auditPseudonymKey }}
  - name: ENTERPRISE_IDENTITY_TOKEN_HASH_SECRET
    valueFrom:
      secretKeyRef:
        name: {{ .Values.application.existingSecret }}
        key: {{ .Values.application.tokenHashSecretKey }}
  - name: PUBLIC_API_CURSOR_SECRET
    valueFrom:
      secretKeyRef:
        name: {{ .Values.application.existingSecret }}
        key: {{ .Values.application.publicApiCursorSecretKey }}
  - name: REQUEST_TOKEN_HASH_SECRET
    valueFrom:
      secretKeyRef:
        name: {{ .Values.application.existingSecret }}
        key: {{ .Values.application.requestTokenHashSecretKey }}
  - name: DEVELOPER_PLATFORM_SECRET_PROTECTOR_KEY
    valueFrom:
      secretKeyRef:
        name: {{ .Values.application.existingSecret }}
        key: {{ .Values.application.developerPlatformProtectorKey }}
  - name: DOCUMENT_PUBLIC_SHARE_TOKEN_SECRET
    valueFrom:
      secretKeyRef:
        name: {{ .Values.application.existingSecret }}
        key: {{ .Values.application.publicShareTokenSecretKey }}
  - name: CONNECTOR_SYNC_CURSOR_SIGNING_SECRET
    valueFrom:
      secretKeyRef:
        name: {{ .Values.application.existingSecret }}
        key: {{ .Values.application.connectorCursorSecretKey }}
  - name: AI_ASSISTANCE_PROVIDER_CREDENTIAL_LOCAL_KEY
    valueFrom:
      secretKeyRef:
        name: {{ .Values.application.existingSecret }}
        key: {{ .Values.application.aiProviderCredentialKey }}
  - name: AWS_ACCESS_KEY_ID
    valueFrom:
      secretKeyRef:
        name: {{ .Values.objectStorage.existingSecret }}
        key: {{ .Values.objectStorage.accessKeyIdKey }}
  - name: AWS_SECRET_ACCESS_KEY
    valueFrom:
      secretKeyRef:
        name: {{ .Values.objectStorage.existingSecret }}
        key: {{ .Values.objectStorage.secretAccessKeyKey }}
  {{- $endpoint := .Values.floci.endpoint }}
  {{- $settings := dict
    "AWS_REGION" .Values.floci.region
    "MUKUROJI_OBJECT_STORAGE_REGION" .Values.objectStorage.region
    "AWS_ENDPOINT_URL" $endpoint
    "AWS_ENDPOINT_URL_S3" .Values.objectStorage.endpoint
    "AWS_ENDPOINT_URL_SQS" $endpoint
    "SQS_ENDPOINT" $endpoint
    "DYNAMODB_ENDPOINT" $endpoint
    "COGNITO_ENDPOINT" $endpoint
    "FILE_BUCKET_NAME" .Values.objectStorage.fileBucket
    "WORK_ITEM_IMPORT_BUCKET_NAME" .Values.objectStorage.workItemImportBucket
    "ALLOWED_ORIGINS" .Values.publicOrigin
    "WEB_APP_ORIGINS" .Values.publicOrigin
    "AUTOMATION_INBOUND_WEBHOOK_BASE_URL" .Values.publicOrigin
    "NOTIFICATION_EMAIL_APP_ORIGIN" .Values.publicOrigin
    "NOTIFICATION_PUSH_APP_ORIGIN" .Values.publicOrigin
    "NOTIFICATION_SLACK_APP_ORIGIN" .Values.publicOrigin
    "PORT" "3000"
  }}
  {{- range $name, $value := merge (deepCopy .Values.extraEnv) $settings }}
  - name: {{ $name }}
    value: {{ $value | quote }}
  {{- end }}
{{- end -}}
