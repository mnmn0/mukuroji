#!/bin/sh
# Starts the disposable dependencies in a verification cluster and creates the Secrets and the
# ConfigMap that helm/verify/values.yaml names. Safe to rerun; it keeps existing Secrets.
#
# Usage: helm/verify/up.sh <kubeconfig> <context> <namespace>
#
# The kubeconfig and the context are arguments on purpose, and the context must belong to kind or
# k3d, so this never reaches the cluster your shell happens to point at.
set -eu
[ "$#" -eq 3 ] || { echo 'Usage: helm/verify/up.sh <kubeconfig> <context> <namespace>' >&2; exit 2; }
kubeconfig="$1"
context="$2"
namespace="$3"
case "$context" in
  kind-* | k3d-*) ;;
  *) echo "Refusing context $context: only kind-* and k3d-* clusters are for verification." >&2; exit 2 ;;
esac
root="$(cd "$(dirname "$0")/../.." && pwd)"
kube() { kubectl --kubeconfig "$kubeconfig" --context "$context" --namespace "$namespace" "$@"; }
# Applies what a `create --dry-run` prints, so a rerun updates it.
put() { kube create "$@" --dry-run=client --output yaml | kube apply --server-side --force-conflicts --filename - >/dev/null; }

kube create namespace "$namespace" --dry-run=client --output yaml | kube apply --filename - >/dev/null
if ! kube get secret mukuroji-application >/dev/null 2>&1; then
  kube create secret generic mukuroji-application >/dev/null
fi
# Adds only the keys that are missing, so a Secret from an older revision keeps its values.
existing_keys="$(kube get secret mukuroji-application --output go-template='{{range $key, $value := .data}}{{$key}} {{end}}')"
for key in audit-pseudonym-key token-hash-secret public-api-cursor-secret request-token-hash-secret \
  developer-platform-protector-key public-share-token-secret connector-cursor-secret ai-provider-credential-key; do
  case " $existing_keys " in *" $key "*) continue ;; esac
  case "$key" in
    ai-provider-credential-key) value="$(openssl rand -base64 32)" ;;
    *) value="$(openssl rand -hex 32)" ;;
  esac
  kube patch secret mukuroji-application --type merge --patch "{\"stringData\":{\"$key\":\"$value\"}}" >/dev/null
done
put secret generic mukuroji-postgres \
  --from-literal=url='postgres://postgres:verification-only@postgres:5432/mukuroji'
put secret generic mukuroji-object-storage \
  --from-literal=access-key-id=test --from-literal=secret-access-key=test
put configmap floci-ready-hooks --from-file="$root/floci/init/ready.d"
put configmap floci-tables --from-file="$root/floci/init/dynamodb"
kube apply --filename "$root/helm/verify/dependencies.yaml" >/dev/null
kube rollout status deployment/postgres --timeout=180s
kube rollout status deployment/floci --timeout=300s

# Floci's setup writes the user pool, queue URLs, and most table names. The rest are the names the
# server uses for the tables it creates itself. A failed read stops here, before the ConfigMap changes.
generated="$(mktemp)"
environment="$(mktemp)"
trap 'rm -f "$generated" "$environment"' 0
kube exec deployment/floci -- cat /app/generated/cognito.env /app/generated/services.env >"$generated"
sed -E "s/^([A-Z0-9_]+)='(.*)'\$/\\1=\\2/" "$generated" >"$environment"
cat "$root/helm/verify/server-tables.env" >>"$environment"
put configmap mukuroji-floci --from-env-file="$environment"
echo "Verification dependencies are ready in $context/$namespace."
