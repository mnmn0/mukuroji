# Static Web app of the onprem deployment. The Helm chart mounts the nginx server configuration.
# Build from the repository root: docker build -f helm/images/web.Dockerfile -t <name>:<tag> .
# BUILD_IMAGE and RUNTIME_IMAGE let a build take the same digests from another registry.
ARG BUILD_IMAGE=docker.io/oven/bun:1.3.10@sha256:b86c67b531d87b4db11470d9b2bd0c519b1976eee6fcd71634e73abfa6230d2e
ARG RUNTIME_IMAGE=docker.io/nginxinc/nginx-unprivileged:1.29-alpine-slim@sha256:59678856b05324b7f6371f26eb1520be7fcd8bdc8ab380fc4913db8503e5a842
FROM ${BUILD_IMAGE} AS build
ARG MUKUROJI_APPLICATION_COMMIT_SHA=""
# The Web app and the API each report this commit; an image without it could not tell that they differ.
RUN echo "${MUKUROJI_APPLICATION_COMMIT_SHA}" | grep -Eqx '[0-9a-f]{40}' || \
    { echo 'Pass --build-arg MUKUROJI_APPLICATION_COMMIT_SHA="$(git rev-parse HEAD)".' >&2; exit 1; }
WORKDIR /src
COPY package.json bun.lock ./
COPY contracts/package.json contracts/
COPY server/package.json server/
COPY web/package.json web/
COPY cdk/package.json cdk/
RUN bun install --frozen-lockfile --filter web --ignore-scripts
COPY contracts contracts
COPY web web
# The Web app calls the API on its own origin; the Ingress sends /api to the API.
ENV VITE_API_BASE_URL=/api \
    VITE_PROJECTS_API_BASE_URL=/api \
    VITE_WORKSPACE_API_BASE_URL=/api \
    VITE_ENTERPRISE_IDENTITY_API_BASE_URL=/api \
    VITE_WEB_BUILD_COMMIT_SHA=${MUKUROJI_APPLICATION_COMMIT_SHA}
RUN bun run --cwd web build

FROM ${RUNTIME_IMAGE}
ARG MUKUROJI_APPLICATION_COMMIT_SHA=""
LABEL org.opencontainers.image.source="https://github.com/mnmn0/mukuroji" \
      org.opencontainers.image.revision="${MUKUROJI_APPLICATION_COMMIT_SHA}"
COPY --from=build --chown=0:0 /src/web/dist /usr/share/nginx/html
COPY --chown=0:0 LICENSE NOTICE /usr/share/licenses/mukuroji/
USER 101:101
EXPOSE 8080
