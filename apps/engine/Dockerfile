# syntax=docker/dockerfile:1.7
# Weir engine image (BUILD_PLAN T0.5). Build from the repository root:
#   docker build -f apps/engine/Dockerfile -t weir-engine .
# Stages: install the workspace slice with pnpm, bundle with esbuild (workspace packages compiled
# in), `pnpm deploy --prod` a flat node_modules, then copy both onto distroless Node 24 (non-root).

ARG NODE_IMAGE=node:24-trixie-slim
ARG RUNTIME_IMAGE=gcr.io/distroless/nodejs24-debian13:nonroot

FROM ${NODE_IMAGE} AS base
ENV CI=true PNPM_STORE_DIR=/pnpm/store
RUN npm install --global pnpm@12.31.0 && npm cache clean --force
WORKDIR /repo

FROM base AS build
ARG APP=engine
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=weir-pnpm-store,target=/pnpm/store \
    pnpm fetch --store-dir "$PNPM_STORE_DIR"
COPY . .
RUN --mount=type=cache,id=weir-pnpm-store,target=/pnpm/store \
    pnpm install --offline --frozen-lockfile --store-dir "$PNPM_STORE_DIR" --filter "@weir/app-${APP}..."
RUN pnpm --filter "@weir/app-${APP}" run build
RUN --mount=type=cache,id=weir-pnpm-store,target=/pnpm/store \
    pnpm --filter "@weir/app-${APP}" deploy --prod --store-dir "$PNPM_STORE_DIR" \
      --config.node-linker=hoisted /out \
 && rm -rf /out/src /out/*.ts /out/*.mjs /out/Dockerfile
# better-auth's optional drizzle-kit peer (with its esbuild and tsx) is linked because the workspace
# has drizzle-kit, but nothing loads it at runtime and its Go binaries carry stdlib CVEs (T8.4,
# docs/security/scan-triage.md): keep it out of the image.
RUN rm -rf /out/node_modules/drizzle-kit /out/node_modules/@esbuild-kit /out/node_modules/esbuild \
      /out/node_modules/@esbuild /out/node_modules/tsx

FROM ${RUNTIME_IMAGE} AS runtime
ARG APP=engine
ENV NODE_ENV=production ENGINE_HEALTH_PORT=3002
WORKDIR /app
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /repo/apps/${APP}/dist ./dist
USER nonroot
EXPOSE 3002
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:'+(process.env.ENGINE_HEALTH_PORT||3002)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["--enable-source-maps", "dist/main.js"]
