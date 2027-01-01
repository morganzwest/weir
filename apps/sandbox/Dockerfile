# syntax=docker/dockerfile:1.7
# Weir sandbox image (BUILD_PLAN T0.5, T2.6). Build from the repository root:
#   docker build -f apps/sandbox/Dockerfile -t weir-sandbox .
# Stages: install the workspace slice with pnpm, bundle with esbuild (workspace packages compiled
# in), `pnpm deploy --prod` a flat node_modules, compile isolated-vm's native module from source
# against this exact Node 24, then copy everything onto distroless Node 24 (non-root, no shell).
#
# SEC-05 at run time (compose sets these; see infra/compose/docker-compose.yml): read-only root
# filesystem, non-root user, no capabilities, default seccomp profile, sandbox_net only.

# Build on Debian 13 (trixie) to match the distroless runtime's glibc: a native module built
# against a newer glibc would not load there. Name the release: `node:24-slim` is still Debian 12.
ARG NODE_IMAGE=node:24-trixie-slim
ARG RUNTIME_IMAGE=gcr.io/distroless/nodejs24-debian13:nonroot

FROM ${NODE_IMAGE} AS base
ENV CI=true PNPM_STORE_DIR=/pnpm/store
RUN npm install --global pnpm@12.31.0 && npm cache clean --force
WORKDIR /repo

FROM base AS build
ARG APP=sandbox
# Toolchain for node-gyp (isolated-vm is a C++ addon).
RUN apt-get update \
 && apt-get install --yes --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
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
# isolated-vm (pinned in package.json) ships prebuilt binaries; build it from source instead so the
# image runs only code compiled here, against this Node's headers, then prove it loads and isolates.
RUN cd /out/node_modules/isolated-vm \
 && rm -rf prebuilds build \
 && node /usr/local/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild \
      --release --jobs max --nodedir=/usr/local \
 && find build -mindepth 1 -maxdepth 1 ! -name Release -exec rm -rf {} + \
 && find build/Release -mindepth 1 ! -name '*.node' -exec rm -rf {} + \
 && cd /out \
 && node --no-node-snapshot -e "const ivm=require('isolated-vm');const i=new ivm.Isolate({memoryLimit:8});if(i.createContextSync().evalSync('typeof require')!=='undefined')process.exit(1);"

FROM ${RUNTIME_IMAGE} AS runtime
ARG APP=sandbox
ENV NODE_ENV=production SANDBOX_PORT=8080
WORKDIR /app
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /repo/apps/${APP}/dist ./dist
USER nonroot
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:'+(process.env.SANDBOX_PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# --no-node-snapshot: isolated-vm requires it on Node 20 and later (SPEC §7.5).
CMD ["--no-node-snapshot", "--enable-source-maps", "dist/main.js"]
