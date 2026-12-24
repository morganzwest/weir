# Phase 2 demo: durable flows run

BUILD_PLAN Phase 2 outcome and milestone M2: a flow defined in JSON runs code, HTTP and record
steps with checkpoints and retries; runs are visible live; retry from failure works; flows chain
via emit; loops stop at the hop limit; a run survives the engine being killed mid-step with no
step executed twice.

## What is here

| Path | What it is |
|---|---|
| `flows/*.json` | Demo flows as §6.3 definitions. `pnpm db:seed -- --demo-stub <url>` publishes them in Arvel Apartments, filling in `$DEMO_STUB_CONNECTION_ID` and `$DEMO_STUB_BASE_URL`. |
| `stub/server.mjs` | HTTPS stub of an external channel manager. Honours `Idempotency-Key` like payment APIs (first request performs the effect, repeats get the stored answer with `Idempotent-Replayed: true`) and logs every request. `?fail=N` answers 503 to the first N attempts of a step, `?delayMs=M` holds the answer back after storing the effect. |
| `make-certs.sh` | Throwaway CA and server certificate for `stub.weir.test` (in `.certs/`, gitignored). |
| `docker-compose.demo.yml` | Overlay on `infra/compose/docker-compose.apps.yml`: the stub on the compose network as `stub.weir.test`, and the engine trusting the demo CA and allowed to reach that one host on its private address. |
| `run-demo.mjs` | Drives the scenarios through the public API and prints the evidence from Postgres and the stub. |
| `apps/console/demo/phase-2.demo.ts` | The console part (Playwright against the containerised web). |

The HTTP target is a local stub rather than a public test endpoint so the demo is offline,
deterministic (fails exactly N times) and can prove idempotency from the provider's side. HTTP
steps only reach public addresses, so the stub is reached through the operator allow-list
`WEIR_EGRESS_PRIVATE_HOSTS=stub.weir.test`, which the overlay sets for the engine
only. Loopback and link-local stay blocked even for listed names.

## Flows

- **Demo: booking sync** (`demo.booking.received`): record `pms.reservation` get, code "Price the
  stay" (calls the stub's rates endpoint with `weir.fetch` through the "Demo stub" connection),
  HTTP POST to the stub's bookings endpoint with the connection's sealed `Authorization` header,
  record `work_orders.work_order` create, message on the webchat conversation, emit
  `demo.booking.synced`. Retries 3 (four attempts).
- **Demo: booking follow-up** (`demo.booking.synced`): record get, condition on `apartmentReady`,
  one code step per branch.
- **Demo: loop ping / loop pong**: each answers the other's event, a loop the gateway stops at the
  workspace's `max_hops` (8 by default).

## Run it

```sh
sh infra/demo/phase-2/make-certs.sh
node infra/scripts/compose-dev.mjs up --demo        # builds web, api, engine, sandbox, stub
pnpm db:migrate
pnpm db:seed -- --demo-stub https://stub.weir.test:8443
node infra/demo/phase-2/run-demo.mjs happy failing loop crash
FAILED_RUN_ID=<printed by "failing"> DEMO_EVIDENCE_DIR=<dir> \
  pnpm --filter @weir/console exec playwright test -c playwright.demo.config.ts
```

Sign in at http://127.0.0.1:3000 as `morgan.west@nqg.example` / `weir-demo-password`, workspace
Arvel Apartments, Runs.

## What each scenario proves

- `happy`: steps n2 to n7 completed with outputs (checkpoints); n4 has `attempt` 3 and two
  `step.retry` ledger entries after the stub answered 503 twice; the follow-up run in the same
  correlation at hop 1 (emit chain) and its condition branch.
- `failing`: n4 failed after four attempts, run failed. The console journey retries it from the
  failed step: n2 and n3 are memoised, n4 succeeds on its fifth request, the run completes.
- `loop`: runs at hops 0 to 7 complete, the run at the limit fails with "Hop limit exceeded", the
  blocked event is stored with status `blocked`.
- `crash`: the engine container is killed with `docker kill` while n4 waits for the stub; after
  `docker start` the run completes once the step's lease ends. Every step has `attempt` 1 and one
  `step.completed`; the stub saw the same `Idempotency-Key` twice and performed one booking (the
  repeat was answered from the stored effect); one webchat message and one emitted event exist.
  At-least-once execution with the same key is the contract; effectively-once needs
  idempotent connectors, which the built-in stubs, webchat and the gateway are.

The PMS and work order connectors are in-memory stubs: their state is lost when the
engine restarts, but created IDs derive from the workspace and the side-effect key, so a repeat
after a restart returns the same work order ID.
