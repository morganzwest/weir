# syntax=docker/dockerfile:1.7
# Weir marketing website image (D-215). Build from the repository root:
#   docker build -f apps/website/Dockerfile -t weir-website .
# Stages: install the workspace slice with pnpm, `next build` (compiles the design pages and the
# MDX docs, prerenders every page and fails on a dead link), then copy the standalone tree onto
# distroless Node 22 (non-root). Every page is static, so the image holds no content sources.

ARG NODE_IMAGE=node:22-slim
ARG RUNTIME_IMAGE=gcr.io/distroless/nodejs22-debian12:nonroot

FROM ${NODE_IMAGE} AS base
ENV CI=true PNPM_STORE_DIR=/pnpm/store NEXT_TELEMETRY_DISABLED=1
RUN npm install --global pnpm@12.18.0 && npm cache clean --force
WORKDIR /repo

FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=weir-pnpm-store,target=/pnpm/store \
    pnpm fetch --store-dir "$PNPM_STORE_DIR"
COPY . .
RUN --mount=type=cache,id=weir-pnpm-store,target=/pnpm/store \
    pnpm install --offline --frozen-lockfile --store-dir "$PNPM_STORE_DIR" --filter "@weir/website..."
# Where "Sign in" goes (the console). Inlined into the pages at build time.
ARG NEXT_PUBLIC_APP_URL=http://127.0.0.1:3000
RUN NEXT_PUBLIC_APP_URL="$NEXT_PUBLIC_APP_URL" pnpm --filter @weir/website run build

FROM ${RUNTIME_IMAGE} AS runtime
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3010 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build /repo/apps/website/.next/standalone ./
COPY --from=build /repo/apps/website/.next/static ./apps/website/.next/static
COPY --from=build /repo/apps/website/public ./apps/website/public
USER nonroot
EXPOSE 3010
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3010)+'/').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["apps/website/server.js"]
