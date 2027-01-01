# ADR 0007: One idempotency key for all automatic retries of a step

- **Status:** Accepted
- **Date:** 2027-01-01
- **Requirements:** FR-72 (retries), FR-75 (retry from failed step), SPEC §7.3
- **Changes:** the key formula in SPEC §7.3, golden rule 4 in `CLAUDE.md` and `docs/CONVENTIONS.md` §7
- **Implemented in:** `packages/schemas/src/flow-step.ts`, `packages/engine/src/advance.ts`,
  `packages/engine/src/capability.ts`, `packages/engine/src/capability-server.ts`,
  `packages/engine/src/handlers/http.ts`, `packages/engine/src/handlers/mcp.ts`,
  `steps.maybe_applied_attempt` (migration 0078)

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

The run page says next to a failed step that has side effects that a retry sends a new key and can repeat them.

### An answer of 409 to a repeated key

Some services answer 409 while they still work on an earlier request with the same key. HTTP steps and MCP
steps therefore retry a 409, with the usual backoff and up to the step's limit, when an earlier attempt of the
same series may have reached the service:

| Earlier attempt | May have reached the service |
|---|---|
| Timed out or cut off after the request could be sent, or answered 408 or 5xx | Yes |
| Interrupted, or stopped at the step's time limit | Yes |
| Host not found, connection or TLS refused, connection timed out | No |
| Answered 425 or 429 | No, the service refused the request without doing the work |

In every other case, such as a first attempt, a 409 is a real conflict and fails the step at once.
`steps.maybe_applied_attempt` keeps the latest attempt that may have reached the service. It counts only when it
is not older than `first_attempt`, so a manual retry starts without it. MCP steps do this only for tools that are
safe to repeat. After the last attempt the step's error says to check the service for the result.

Code steps see the 409 in the answer of `weir.fetch` and decide themselves. Code that throws is retried.

### A request that differs between attempts

Templates read checkpointed data, so an automatic retry normally sends the same request. If an HTTP step's
request does differ, a service that compares bodies refuses it. That is a visible failure, and safer than doing
the work twice. In a code step, a different request has a different hash and so a different key, as before.

## Consequences

- A service that honours the key applies a step once, whatever the number of automatic retries.
- Some services store the answer under its key and repeat it. A stored success is what a retry needs: the step
  completes with the first answer, even if the data at the service has changed since. A stored server error
  answers every automatic retry, so the step fails after its retries where a new key might have worked. "Retry
  from failed step" sends a new key.
- Two identical `weir.fetch` calls in one code step share a key, so a service that honours it does the work
  once. To do it twice, make the requests differ, for example with a line number in the body, or set an
  `Idempotency-Key` header in the code. Derive that header from the run's data and not from a random value, so
  that a retry sends it again.
- HubSpot messages benefit too: a retry finds the message that an earlier attempt stored, and looks for it in
  the thread before it sends.
- Calls to other flows and emitted events keep one key per attempt. They stay inside Weir, and a retry has to
  start the called flow again. An emit step that is retried after its event was published, for example because
  the step ran out of time, publishes the event again. An interrupted attempt that runs again does not.
- The key needs no migration. A step that is between two attempts during the update sends its next request with
  the key of its first attempt. `steps.maybe_applied_attempt` starts empty, so for that step a 409 is still final
  until another attempt may have reached the service.
- The capability token now carries the key, and each version refuses the other's tokens. While an old and a new
  engine run side by side during an update, a `weir.fetch` call that reaches the other engine is refused with
  401. Code that throws on this is retried with a new token.
