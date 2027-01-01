# syntax=docker/dockerfile:1.7
# Weir web console image (BUILD_PLAN T0.5). Build from the repository root:
#   docker build -f apps/console/Dockerfile -t weir-console .
# Stages: install the workspace slice with pnpm, `next build` (standalone output, which traces
# only the files the server needs), then copy the standalone tree onto distroless Node 24 (non-root).

ARG NODE_IMAGE=node:24-trixie-slim
ARG RUNTIME_IMAGE=gcr.io/distroless/nodejs24-debian13:nonroot

FROM ${NODE_IMAGE} AS base
ENV CI=true PNPM_STORE_DIR=/pnpm/store NEXT_TELEMETRY_DISABLED=1
RUN npm install --global pnpm@12.31.0 && npm cache clean --force
WORKDIR /repo

FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=weir-pnpm-store,target=/pnpm/store \
    pnpm fetch --store-dir "$PNPM_STORE_DIR"
COPY . .
RUN --mount=type=cache,id=weir-pnpm-store,target=/pnpm/store \
    pnpm install --offline --frozen-lockfile --store-dir "$PNPM_STORE_DIR" --filter "@weir/console..."
# Where `next build` points the same-origin /v1/stream rewrite (D-90). Rewrites are fixed at build
# time; the local apps stack passes http://api:3001, production routes the path in Caddy instead.
ARG WEIR_API_URL=http://127.0.0.1:3001
RUN WEIR_API_URL="$WEIR_API_URL" pnpm --filter @weir/console run build

FROM ${RUNTIME_IMAGE} AS runtime
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build /repo/apps/console/.next/standalone ./
COPY --from=build /repo/apps/console/.next/static ./apps/console/.next/static
COPY --from=build /repo/apps/console/public ./apps/console/public
USER nonroot
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["apps/console/server.js"]
