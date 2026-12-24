# Performance and chaos results

How to run: `infra/load/README.md`. Staging and reference host
steps for the owner: `docs/runbooks/load-test.md`.

## 2026-12-06: developer machine, fake models (T8.3)

**Environment.** Windows 11, Docker Desktop 29.5.3 (WSL 2 backend, 24 logical CPUs and 23.5 GB
available to Docker), the `weir-load` compose project: production images of api, engine (two
replicas, `ENGINE_RUN_CONCURRENCY` 8 each), sandbox, Postgres 16 with data on tmpfs, OTel collector
and Jaeger. k6 2.4.0 in the `grafana/k6` image on the stack's network, calling `api:3001`
directly. One workspace ("Load test") with rate limits at 6,000 a minute. Phase 8 branch with
Both publish optimisations below applied; the images also contained other Phase 8 work in progress at the time.

This is not the reference host (4 vCPU, 16 GB EC2): the machine has more cores, and tmpfs removes
the cost of fsync on commit. The numbers show the software has headroom and where it contends,
not the reference host's absolute latency.

### Summary

| Requirement | Target | Result | Verdict |
|---|---|---|---|
| NFR-01 gateway accept latency at 50 events/s | p95 < 150 ms | p95 15.2 ms, p99 17.4 ms, max 40.2 ms over 15,001 events in 5 min; 0 refused, 0 dropped | PASS |
| NFR-02 checkpoint to next step start | p95 < 250 ms | p95 16 ms, p99 20 ms, max 74 ms over 7,203 gaps (2,401 runs at 20 runs/s for 2 min) | PASS |
| NFR-04 no checkpointed step lost on crash; every run completes exactly once | all 200 runs complete, each step checkpointed once, ledger verifies | 200/200 completed, 1,000/1,000 steps checkpointed once, one `run.started` and one `run.completed` per run, ledger verify 34,914 entries, 0 failures | PASS |

### NFR-01: gateway (`k6/nfr-01-gateway.js`)

`load.gateway.ping` at a constant 50 events/s, 30 s warm-up then 5 min measured; no flow
subscribes, so each request is the full POST /v1/events path: key lookup, the ordered checks,
the event row, its ledger entry and the routing lookup.

| Run | Measured | p50 | p95 | p99 | max | Failed checks |
|---|---|---|---|---|---|---|
| First run, before the optimisations (3 min) | 9,001 | 15.5 ms | 35.6 ms | 106.0 ms | 278.1 ms | 0 |
| After the first (5 min) | 15,001 | 13.4 ms | 17.8 ms | 23.7 ms | 88.5 ms | 0 |
| Final, after both (5 min) | 15,001 | 12.1 ms | 15.2 ms | 17.4 ms | 40.2 ms | 0 |

### NFR-02: step scheduling (`k6/nfr-02-steps.js` and the runner's query)

20 runs/s of "Load: step chain" (record get, code in the sandbox, condition, record get) for
2 min, about 80 steps/s across both engines. Gap = `steps.started_at` minus the previous step's
`ended_at` in the same run, after every run finished.

| Run | Runs | Gap p50 | Gap p95 | Gap p99 | Event to first step p95 | POST /v1/events p50 / p95 | Arrival rate held |
|---|---|---|---|---|---|---|---|
| First run, before the optimisations | 2,123 | 48 ms | 80 ms | 102 ms | 213 ms | 4,898 ms / 7,116 ms | No (16.9/s, k6 ran out of VUs) |
| After the first | 2,343 | 41 ms | 79 ms | 102 ms | 243 ms | 641 ms / 3,056 ms | No (19.5/s) |
| Final, after both | 2,401 | 12 ms | 16 ms | 20 ms | 55 ms | 18.4 ms / 22.5 ms | Yes (20.0/s, 0 dropped) |

NFR-02 itself passed in every run. The finding was the accept latency of events that start runs
(see findings 1). The step from the second to the third row is larger than the second alone explains
(it only changes the first publish of a process); the final run also followed the 5 min
NFR-01 run on the same stack, which warmed the processes and Postgres, and used rebuilt images
that included other Phase 8 changes. Treat the second row as the conservative figure for
routed publishes under engine load until it is measured on the reference host.

### NFR-04: chaos (`chaos.mjs`)

200 `load.chaos.requested` events (25 in flight; all accepted in 4.2 s), each starting "Load:
chaos": record get, code, a 20 s delay, code, record get. Engines were killed with SIGKILL and
started again 2 s later: engine 1 at +5 s, engine 2 at +12 s, engine 1 at +20 s, then both
together at +27 s while the delays ended and 20 runs were still running their last steps. Kills
stop once every run has finished (4 of the 10 planned were needed).

| Check | Result |
|---|---|
| Events accepted, each with one run | 200 / 200 |
| Runs completed (none failed, none stuck) | 200 / 200, last one 34.7 s after the first publish |
| Run duration | p50 22.6 s, p95 27.2 s, max 27.7 s (20 s of it is the delay) |
| Steps with a completed checkpoint and output | 1,000 / 1,000 |
| `step.completed` entries per step | exactly 1 for every step |
| `run.started` and `run.completed` per run | exactly 1 each |
| Steps needing a second attempt | 0 |
| `POST /v1/ledger/verify` | ok, 34,914 entries, 0 failures |

No attempt needed re-running: the kills landed between attempts (on queued `run.advance` jobs and
sleeping delays), which pg-boss handed to the surviving or restarted engine. Re-execution of an
attempt killed mid-handler under its lease is covered by the engine crash test
(`packages/engine/src/test/crash-worker.ts`) and the Phase 2 demo's `crash` scenario.

### Findings and fixes

1. **The workspace ledger lock was held across whole engine transactions.** Engine
   checkpoints appended to the ledger early and kept the per-workspace lock through several more
   round trips; the gateway appended before routing. Every publish of the workspace queued behind
   them: POST /v1/events p50 4.9 s at 17 events/s. Ledger appends are now deferred to just before
   commit (`beforeCommit` in `packages/db`), and the gateway appends after routing.
2. **The api deadlocked its pool on the first concurrent publishes.** The first chaos
   attempt sent 25 publishes into a fresh api; the first started the pg-boss producer inside its
   transaction while the other connections waited for the workspace lock it held, and the api
   never answered again. The producer now starts before the transaction; regression test
   `packages/gateway/src/publish-pool.int.test.ts` hangs without the fix and passes with it.
3. **Known limit, not fixed: publishes of one workspace are serialised.** An idle routed
   publish takes about 28 ms end to end (14 ms without a subscribing flow), so one workspace takes
   roughly 35 routed events/s before latency climbs, fewer when the engine competes for Postgres.
   NFR-01 is met with room to spare.
4. **Default rate limits are below NFR-01's rate.** 600 events a minute per workspace and 300 per
   key refuse most of 50 events/s; the test raises them in Guardrails, as an operator would
   for a high-volume integration. No change to the defaults.
