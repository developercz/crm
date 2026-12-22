# syntax=docker/dockerfile:1.7
# Image API. Vícestupňový build, běh bez rootu, image připnutý přes digest (CLAUDE.md, ADR-60).
ARG NODE_IMAGE=node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9

FROM ${NODE_IMAGE} AS build
WORKDIR /src
# pnpm s ověřeným otiskem z package.json a pnpm-lock.yaml (B11-K1). Nastavení integrity instalace je v pnpm-workspace.yaml.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY tools/ci/install-pnpm.sh tools/ci/
RUN sh tools/ci/install-pnpm.sh .
COPY apps/api/package.json apps/api/
RUN pnpm install --frozen-lockfile --filter @crm/api
COPY apps/api apps/api
RUN pnpm --filter @crm/api build \
 && pnpm --filter @crm/api deploy --prod --legacy /out

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    CONTRACT_PATH=/app/contract/crm-openapi.yaml \
    EVENTS_SCHEMA_DIR=/app/contract/events \
    ERASURE_JOURNAL_SCHEMA_PATH=/app/contract/erasure-journal-entry.v1.json \
    MESSAGES_DIR=/app/i18n/messages \
    MIGRATIONS_DIR=/app/migrations
WORKDIR /app
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/package.json ./package.json
COPY --from=build /src/apps/api/dist ./dist
COPY apps/api/migrations ./migrations
COPY docs/api/crm-openapi-v1.30.yaml ./contract/crm-openapi.yaml
COPY docs/events/schemas ./contract/events
COPY docs/provoz/schemas/erasure-journal-entry.v1.json ./contract/erasure-journal-entry.v1.json
COPY i18n/messages ./i18n/messages
# Uživatel node (1000) bez práv k zápisu do /app. Souborový systém je v Kubernetes jen pro čtení.
USER 1000:1000
EXPOSE 8080 9000
CMD ["node", "dist/main.js"]
