# ADR 0007: One idempotency key for all automatic retries of a step

- **Status:** Accepted
- **Date:** 2027-01-01
- **Requirements:** FR-72 (retries), FR-75 (retry from failed step), SPEC §7.3
- **Changes:** the key formula in SPEC §7.3, golden rule 4 in `CLAUDE.md` and `docs/CONVENTIONS.md` §7
- **Implemented in:** `packages/schemas/src/flow-step.ts`, `packages/engine/src/advance.ts`,
  `packages/engine/src/capability.ts`, `packages/engine/src/capability-server.ts`

## Context

The key of a step's side effects was `runId:nodeId:attempt`. It stayed the same when an interrupted attempt
ran again, but every retry was a new attempt with a new key.

The most common reason for a retry is a request that timed out. The service may have done the work, and only
its answer was lost. With a new key, a service that honours `Idempotency-Key` does the work a second time. The
Stripe, HubSpot and Aircall actions already removed the attempt from the key for this reason. HTTP steps,
`weir.fetch`, MCP tools, record steps and messages did not.

## Decision

The key is `runId:nodeId:firstAttempt`. `firstAttempt` is the first attempt of the current series, which
`steps.first_attempt` already stores for counting retries.

| Situation | Key |
|---|---|
| An interrupted attempt runs again | The same |
| An automatic retry | The same |
| "Retry from failed step" | New, because it starts a new series |
| Replay | New, because it is a new run |

A `weir.fetch` call adds a hash of the request, as before. The key travels in the signed capability token.

### Options

| Option | For | Against |
|---|---|---|
| A. Keep the attempt in the key | No change | A timeout can charge a guest twice |
| B. `runId:nodeId` only | One key for the whole run | After a manual retry, a service that stored the failure answers with it again, and one that compares bodies refuses a corrected request |
| **C. `runId:nodeId:firstAttempt`** | Covers automatic retries, same format, no migration | A manual retry can repeat work the service did |

### Manual retry

A person retries after looking at the run, often after fixing a connection or the service. They need a request
the service treats as new, so option C gives a new key. The Stripe, HubSpot and Aircall actions still ignore
the last part of the key, so there a manual retry keeps finding what the first series made.

### A request that differs between attempts

Templates read checkpointed data, so an automatic retry normally sends the same request. If an HTTP step's
request does differ, a service that compares bodies refuses it. That is a visible failure, and safer than doing
the work twice. In a code step, a different request has a different hash and so a different key, as before.

## Consequences

- A service that honours the key applies a step once, whatever the number of automatic retries.
- Some services store a server error under its key and answer every automatic retry with it. Such a step fails
  after its retries where a new key might have worked. "Retry from failed step" sends a new key.
- HubSpot messages benefit too: a retry finds the message that an earlier attempt stored, and looks for it in
  the thread before it sends.
- Calls to other flows and emitted events keep one key per attempt. They stay inside Weir, and a retry has to
  start the called flow again.
- No migration. A step that is between two attempts during the update sends its next request with the key of
  its first attempt.
