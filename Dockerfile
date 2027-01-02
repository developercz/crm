# syntax=docker/dockerfile:1.7
# Image API. Vícestupňový build, běh bez rootu, image připnutý přes digest (CLAUDE.md, ADR-60).
# Build v Node na Debianu bookworm, běh v distroless Node od Google bez shellu a správce balíčků (ADR-168).
# Závislosti API jsou čistý JavaScript bez nativních modulů (strictDepBuilds, prázdné allowBuilds), proto se
# rozdílná verze glibc mezi buildem (bookworm) a během (Debian 13) neprojeví. Node v běhu je z distroless image.
ARG NODE_IMAGE=node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
ARG RUNTIME_IMAGE=gcr.io/distroless/nodejs26-debian13:nonroot@sha256:1999add58ac3e8267655ac284abb7a518edd4bc39c2d41fa77beb50844421661

FROM ${NODE_IMAGE} AS build
WORKDIR /src
# pnpm s ověřeným otiskem z package.json a pnpm-lock.yaml (B11-K1). Nastavení integrity instalace je v pnpm-workspace.yaml.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY tools/ci/install-pnpm.sh tools/ci/
RUN sh tools/ci/install-pnpm.sh .
COPY apps/api/package.json apps/api/
COPY packages/conditions/package.json packages/conditions/
COPY packages/i18n-runtime/package.json packages/i18n-runtime/
COPY packages/outbound-gateway/package.json packages/outbound-gateway/
COPY packages/standard-webhooks/package.json packages/standard-webhooks/
COPY packages/tracing/package.json packages/tracing/
RUN pnpm install --frozen-lockfile --filter @crm/api...
COPY packages/conditions packages/conditions
COPY packages/i18n-runtime packages/i18n-runtime
COPY packages/outbound-gateway packages/outbound-gateway
COPY packages/standard-webhooks packages/standard-webhooks
COPY packages/tracing packages/tracing
COPY apps/api apps/api
# Sdílené balíčky (jazyk podmínek ADR-200, texty ICU, brána odchozích volání a Standard Webhooks ADR-246, ADR-255,
# trasování ADR-330) se sestaví
# před API, deploy je přibalí do node_modules jako sestavený dist.
RUN pnpm --filter @crm/conditions build \
 && pnpm --filter @crm/i18n-runtime build \
 && pnpm --filter @crm/outbound-gateway build \
 && pnpm --filter @crm/standard-webhooks build \
 && pnpm --filter @crm/tracing build \
 && pnpm --filter @crm/api build \
 && pnpm --filter @crm/api deploy --prod --legacy /out

FROM ${RUNTIME_IMAGE} AS runtime
# Distroless nemá shell, apt ani npm. Opravy distribuce přicházejí jen novým digestem základního image (ADR-168).
# Vstupní bod image (/nodejs/bin/node) se ruší a node je na PATH, takže příkazy v Kubernetes, compose i CI
# zůstávají v podobě pole ["node", "dist/<skript>.js"] bez shellu.
ENTRYPOINT []
ENV PATH=/nodejs/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    NODE_ENV=production \
    CONTRACT_PATH=/app/contract/crm-openapi.yaml \
    EVENTS_SCHEMA_DIR=/app/contract/events \
    ERASURE_JOURNAL_SCHEMA_PATH=/app/contract/erasure-journal-entry.v1.json \
    CONFIG_PACKAGE_SCHEMA_PATH=/app/contract/config-package.v1.schema.json \
    MESSAGES_DIR=/app/i18n/messages \
    MIGRATIONS_DIR=/app/migrations
WORKDIR /app
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/package.json ./package.json
COPY --from=build /src/apps/api/dist ./dist
COPY apps/api/migrations ./migrations
COPY docs/api/crm-openapi-v1.57.yaml ./contract/crm-openapi.yaml
COPY docs/events/schemas ./contract/events
COPY docs/provoz/schemas/erasure-journal-entry.v1.json ./contract/erasure-journal-entry.v1.json
COPY docs/config/config-package.v1.schema.json ./contract/config-package.v1.schema.json
COPY i18n/messages ./i18n/messages
# Uživatel nonroot (65532) z distroless bez práv k zápisu do /app. Souborový systém je v Kubernetes jen pro čtení.
USER 65532:65532
EXPOSE 8080 9000
CMD ["node", "dist/main.js"]
