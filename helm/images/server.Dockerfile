# API, worker, and initialization Job of the onprem deployment, from one image.
# Build from the repository root: docker build -f helm/images/server.Dockerfile -t <name>:<tag> .
# BUILD_IMAGE and RUNTIME_IMAGE let a build take the same digests from another registry.
ARG BUILD_IMAGE=docker.io/oven/bun:1.3.10@sha256:b86c67b531d87b4db11470d9b2bd0c519b1976eee6fcd71634e73abfa6230d2e
ARG RUNTIME_IMAGE=docker.io/oven/bun:1.3.10-slim@sha256:5d5863f35ad9b3acceee8dc134fb2b89f07831129eaeec81af2b19a23dabe3e0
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
RUN bun install --frozen-lockfile --filter server --ignore-scripts
COPY contracts contracts
COPY server server
# Splitting keeps modules that several entries and dynamic imports share in one instance.
RUN bun build --target bun --format esm --splitting --outdir /out/app \
    server/src/handlers/onprem-api.ts \
    server/src/handlers/onprem-worker.ts \
    server/src/handlers/onprem-init.ts

FROM ${RUNTIME_IMAGE}
ARG MUKUROJI_APPLICATION_COMMIT_SHA=""
LABEL org.opencontainers.image.source="https://github.com/mnmn0/mukuroji" \
      org.opencontainers.image.revision="${MUKUROJI_APPLICATION_COMMIT_SHA}"
# /api/health reports it, and the Web app compares it with its own.
ENV MUKUROJI_APPLICATION_COMMIT_SHA=${MUKUROJI_APPLICATION_COMMIT_SHA}
WORKDIR /app
COPY --from=build --chown=0:0 /out/app ./
COPY --chown=0:0 LICENSE NOTICE server/THIRD_PARTY_NOTICES.md ./licenses/
# NODE_ENV stays unset: the chart sets it, because production mode refuses the Floci emulator.
USER 1000:1000
EXPOSE 3000
# A dependency looks for an optional package at start; without --no-install, Bun would download it.
ENTRYPOINT ["bun", "--no-install"]
CMD ["/app/onprem-api.js"]
