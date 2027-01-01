# syntax=docker/dockerfile:1.7
# Weir migration image (T0.6): applies pending Drizzle migrations as weir_owner (SEC-01).
# Build from the repository root:
#   docker build -f infra/migrate/Dockerfile -t weir-migrate .
# Run (production: `docker compose run --rm migrate`, see infra/compose/docker-compose.yml):
#   docker run --rm -e DATABASE_OWNER_URL=postgres://weir_owner:...@host:5432/weir weir-migrate
# The runner (packages/db/scripts/migrate.ts) is bundled with its npm dependencies by build.mjs,
# so the runtime image holds one JS file and the reviewed SQL migrations on distroless Node 24.

ARG NODE_IMAGE=node:24-trixie-slim
ARG RUNTIME_IMAGE=gcr.io/distroless/nodejs24-debian13:nonroot

FROM ${NODE_IMAGE} AS build
ENV CI=true PNPM_STORE_DIR=/pnpm/store
RUN npm install --global pnpm@12.31.0 && npm cache clean --force
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=weir-pnpm-store,target=/pnpm/store \
    pnpm fetch --store-dir "$PNPM_STORE_DIR"
COPY . .
RUN --mount=type=cache,id=weir-pnpm-store,target=/pnpm/store \
    pnpm install --offline --frozen-lockfile --store-dir "$PNPM_STORE_DIR" \
      --filter "@weir/db..." --filter "@weir/config"
RUN cd packages/config && node ../../infra/migrate/build.mjs /out/dist/migrate.mjs \
 && cp -r /repo/packages/db/migrations /out/migrations

FROM ${RUNTIME_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
# migrate.ts finds the SQL at ../migrations relative to the bundle.
COPY --from=build /out/dist ./dist
COPY --from=build /out/migrations ./migrations
USER nonroot
CMD ["--enable-source-maps", "dist/migrate.mjs"]
