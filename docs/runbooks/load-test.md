# Runbook: load and chaos tests on staging (T8.3)

The scripts in `infra/load` were run on a developer machine (`docs/perf/results.md`). NFR-01 and
NFR-02 are defined on the reference host, so the owner repeats them on staging once it exists.
Steps marked **owner** need credentials this repository does not hold.

1. **Owner:** deploy the release to staging (`infra/README.md`). Never use production: the test
   raises a workspace's rate limits and writes thousands of runs.
2. **Owner:** in the staging console, create a workspace "Load test" and, in Guardrails, set Events
   per minute and Events per minute per source to 6,000.
3. **Owner:** create the two flows from `packages/core/src/seed/load-test.ts` (`LOAD_FLOWS`), or run
   `DATABASE_URL=<staging weir_app URL> pnpm --filter @weir/core load:setup -- --out key.json`
   from a host that can reach the database, which also creates the key.
4. **Owner:** create an API key in that workspace (Developers > API keys) with Send events, Read runs
   and Read the ledger, and `export API_KEY=...` in the shell (never on the command line).
5. From a machine outside the host (so the generator does not compete for its CPU):
   ```sh
   docker run --rm -v "$PWD/infra/load/k6:/scripts:ro" -v "$PWD/out:/out" \
     -e API_URL=https://api.<staging domain> -e API_KEY grafana/k6 run /scripts/nfr-01-gateway.js
   docker run --rm -v "$PWD/infra/load/k6:/scripts:ro" -v "$PWD/out:/out" \
     -e API_URL=https://api.<staging domain> -e API_KEY grafana/k6 run /scripts/nfr-02-steps.js
   ```
6. NFR-02 gaps: on the host, run the `checkpointToNextStepMs` query of `infra/load/run.mjs`
   (`nfr-02` step) through `docker compose exec postgres psql -U postgres -d weir`, limited to
   the runs of "Load: step chain" since the test started.
7. **Owner, optional:** chaos on staging. On the host, `docker kill --signal KILL` the engine
   container during a burst of 200 `load.chaos.requested` events and `docker start` it again, then
   check every run completed and `POST /v1/ledger/verify` returns `failures: 0`
   (`infra/load/chaos.mjs` automates this against the local `weir-load` stack only).
8. Add the results as a new section of `docs/perf/results.md`, then archive the "Load test"
   workspace.
