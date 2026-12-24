# Load and chaos tests (BUILD_PLAN T8.3)

k6 scripts for NFR-01 and NFR-02 and a chaos script for NFR-04, run against a disposable copy of
the containerised stack with the fake model providers. Results of the recorded run are in
`docs/perf/results.md`.

| Path | What it is |
|---|---|
| `run.mjs` | Runner: `up`, `setup`, `nfr-01`, `nfr-02`, `chaos`, `down` (default: all but `down`) |
| `docker-compose.load.yml` | Overlay on `infra/compose/docker-compose.apps.yml` and the fake models overlay: project `weir-load`, Postgres on tmpfs, `:load` image tags, two engine replicas, host ports 34xx and 5452 |
| `k6/nfr-01-gateway.js` | 50 events/s of `load.gateway.ping` (no subscribing flow) for 5 min after a 30 s warm-up; thresholds p95 < 150 ms, > 99.9 % accepted, no dropped iterations |
| `k6/nfr-02-steps.js` | 20 runs/s of the four-step "Load: step chain" flow for 2 min; the runner then reads every checkpoint to next step gap from Postgres and checks p95 < 250 ms |
| `chaos.mjs` | 200 runs of "Load: chaos" at once; SIGKILLs engine replicas (one at a time, and once all together) while they run; verdict: one run per event, every run completed, every step checkpointed exactly once, one `run.started` and `run.completed` per run, `POST /v1/ledger/verify` with no failure |
| `lib/verdict.mjs` | Percentiles and the chaos verdict (`node --test infra/load/lib/verdict.test.mjs`) |
| `lib/stack.mjs` | Compose project, ports, psql evidence reader, API helper |

The tenant comes from `pnpm db:seed` plus `pnpm --filter @weir/core load:setup`
(`packages/core/src/seed/load-test.ts`): a "Load test" workspace in the reference organisation
with the two flows, its rate limits raised to 6,000 a minute (the defaults of 600 per
workspace and 300 per key would refuse most of 50 events/s), and an API key with `events:write`,
`runs:read` and `ledger:read`. The key is written to `infra/compose/secrets/load-test.json`
(gitignored, 0600) and passed to k6 by environment name only, never on a command line or in a log.

## Run it

```sh
node infra/load/run.mjs                 # build, up, migrate, seed, setup, nfr-01, nfr-02, chaos
node infra/load/run.mjs nfr-01 --duration 3m      # one step again against the running stack
node infra/load/chaos.mjs --runs 200 --kills 6    # the chaos step with its own options
node infra/load/run.mjs down
```

Needs Docker (with the `grafana/k6` image; k6 runs on the stack's network and calls `api:3001`,
so the Docker Desktop port proxy is not in the measurement), pnpm and Node 22 or later. Raw
results go to `infra/load/.out/*.json` (gitignored).

The evidence queries read Postgres as the bootstrap superuser through `docker compose exec`; all
traffic goes through the public API with the load key.

## On the reference host

NFR-01 and NFR-02 are defined on the reference EC2 (4 vCPU, 16 GB, ADR 0002). To measure there,
run the same scripts against a staging host from a separate machine:

```sh
docker run --rm -v "$PWD/infra/load/k6:/scripts:ro" -v "$PWD/out:/out" \
  -e API_URL=https://api.<staging domain> -e API_KEY grafana/k6 run /scripts/nfr-01-gateway.js
```

with `API_KEY` exported from a key created in the staging "Load test" workspace (Developers > API
keys, scopes Send events, Read runs, Read the ledger) and that workspace's rate limits raised in
Guardrails. Never point these scripts at a workspace that serves real guests. The chaos script
needs Docker access to the engine containers and is for staging only; see
`docs/runbooks/load-test.md` for the owner's steps.
