# Phase 3 demo: agents trigger processes through contracts

BUILD_PLAN Phase 3 outcome: the Guest Experience agent answers from knowledge and calls contracts;
the gateway enforces schema and permission; agent steps decide inside flows. This kit runs it
against the containerised stack (production images) with no provider keys, using the
deterministic fake model providers.

## What is here

| Path | What it is |
|---|---|
| `docker-compose.demo.yml` | Overlay on `infra/compose/docker-compose.apps.yml`: `WEIR_MODEL_PROVIDERS=fake` plus the production opt-in `WEIR_ALLOW_FAKE_MODELS=true` for web, api and engine. `compose-dev.mjs --fake-models` layers it. |
| `run-demo.mjs` | Prints the evidence from Postgres and the container logs: the conversation's events, turns, the run and its steps, the ledger lines, and that provider keys are stored only sealed. |
| `apps/console/demo/phase-3.demo.ts` | The console part (Playwright against the containerised web). |

The fake models play the prototype's simulated agents (agents-pages §3): turns are answered by the
guest desk responder (intent by keyword, the matching granted contract called with arguments from
its schema, the prototype's canned replies, general questions answered from the top knowledge
chunk), and agent steps get the smallest answer that follows the step's response schema (the first
allowed decision). Retrieval, the gateway, the engine, the ledger and the UI are all real.

## Run it

```sh
node infra/scripts/compose-dev.mjs down --apps      # if an older stack is up
docker volume rm weir-dev_pgdata                 # optional: a fresh database
node infra/scripts/compose-dev.mjs up --fake-models # builds web, api, engine, sandbox
pnpm db:migrate
WEIR_MODEL_PROVIDERS=fake pnpm db:seed           # tenant, contracts, agents, knowledge, providers
DEMO_EVIDENCE_DIR=test-results-demo/phase-3 \
  pnpm --filter @weir/console exec playwright test -c playwright.demo.config.ts phase-3
DEMO_EVIDENCE_DIR=test-results-demo/phase-3 node infra/demo/phase-3/run-demo.mjs
```

The engine indexes the five Arvel policy documents a few seconds after the seed (Knowledge page,
status "Indexed"). Sign in at http://127.0.0.1:3000 as `morgan.west@nqg.example` /
`weir-demo-password`, workspace Arvel Apartments, Agents > Guest Experience > Playground.

## What each step proves

1. **Early check-in in the Playground.** "Can we check in early at 12:MM?" as Amelia Hart (MM is
   the current minute: "Early check-in request" runs once per reservation and requested time, its
   idempotency setting, so a repeat asks for a new time): the turn retrieves the check-in policy
   ("Retrieved 4 chunks: Check-in policy §2.1 …"), calls `guest.checkin.early_request` (source
   agent, hop 1, `meta.viaTurn`), the gateway accepts it and starts "Early check-in request", and
   the agent replies with the prototype's copy. The fake model's reply does not quote the clause
   inline; the citation is the retrieved chunk shown in the log, on the turn record (`retrieved`)
   and on the Run page's Agent reasoning tab.
2. **Ungranted contract.** "Can you extend our stay by two nights?" makes the agent try
   `booking.amend`, which it is not granted: the Permission check blocks the event (stored with
   status `blocked`, ledger `event.blocked`) and the agent replies with the fallback "I'm not
   able to do that here, so I've let the team know."
3. **Agent step branches.** In the run, "Apply early check-in policy" decides `approve_free`, the
   condition "Approved free?" takes its `true` port to "Update arrival time" and "Hand back to Guest
   Experience"; "Duty manager sign-off" never runs. The emitted `guest.reply.requested` starts
   "Guest reply", whose "Compose reply" agent step writes the outcome that the message step sends to
   the conversation ("Composed by run … (Guest reply) after the chain completed").
4. **Causation trace.** The Run page's trace nests the guest's event, the turn, the contract event
   and the runs.
5. **Credentials.** The seeded keys are stored sealed (`cv2.` envelopes under the organisation's
   data key); neither a full data dump nor any container log contains them; the console shows only
   the hint.
6. **Pages.** Contracts, Agents, Knowledge and Settings > Model providers in light and dark at
   1440 px and 360 px with axe.
