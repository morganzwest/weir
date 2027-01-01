# ADR 0008: tool calls of a retried agent turn

- **Status:** Accepted.
- **Date:** 2027-01-01
- **Requirements:** FR-43 (agent turn), FR-48 (fallback model), FR-95 (data subject requests), FR-96 (retention), NFR-04 (no lost results), SPEC §7.3 (`agent.turn`, retry 3)
- **Decisions this builds on:** a turn's decision is saved before the reply is sent; a turn may call several connector tools before it answers; side effects carry an idempotency key

## Context

An agent turn is a queue job that is retried when the model provider has an outage. Inside one turn the agent may call connector tools and then ask the model for an answer. Nothing was saved between the two, so an outage after a successful tool call ran the whole turn again, and the tool with it. The second time the model could also choose other arguments than the recorded event has.

SPEC.md says that completed flow steps are never run again (FR-71). It does not say what a retried turn does with its tool calls.

No design can promise "exactly once" for a tool in another system. If the process stops after the tool worked and before Weir saved that, Weir cannot tell whether it ran.

## Options

| Option | For | Against |
|---|---|---|
| A. Send the same idempotency key again and rely on the service | No stored data | Many services ignore the key, and the arguments may differ |
| B. Settle the turn on the first model error after a tool call | Small | The guest gets a fixed apology for every short outage |
| C. A table with one row per tool call | Can be queried | A new tenant table for data that lives for seconds, and the results stay unless something deletes them |
| **D. Store the calls and results on the turn until it decides** | A retry continues where it stopped, and the data goes when the turn decides | One more column that redaction and retention must know |

## Decision

Option D, in migration 0077: `agent_turns.tool_progress`.

- **Before the call.** The contract event and the call, as `calling`, commit in one transaction. Only then is the tool called.
- **After the call.** The result and the `connector.called` ledger entry commit in one transaction.
- **A retry** rebuilds the conversation from the stored calls and asks the model only for what comes next. Usage of the earlier model calls still counts.
- **A call that is still `calling`** may have run. It is made again only if the tool says that a repeat is safe (read-only or idempotent), with the same key and the recorded event's arguments. Otherwise it is not made again, and the turn, the ledger and the console say that the result is unknown. The model is told to claim neither success nor failure.
- **A call that failed for good but may have gone through** (a timeout after sending, a 5xx, an unreadable answer, an internal error of the server) has an unknown result too, unless the tool only reads. A first call is a failure if the tool reported the error itself, or if the server refused the request (JSON-RPC -32601 or -32602). A repeated call that ends in any error, or that the call limit stops, is always unknown: the error does not say how the first call ended. An unknown result stays the turn's reason if the model fails afterwards.
- **A call that certainly never reached the tool**, such as a 429, is marked `not_applied` and may be made again.
- **Two attempts at once.** Each save, the decision's included, checks that the attempt still holds the turn. An attempt that lost it stops before it calls a tool or replies.
- **Text that PostgreSQL refuses.** A refused save would fail every attempt after the tool has run. Stored text is therefore never cut inside a character, and U+0000 and half characters are taken out.
- **The fallback model** (FR-48) now also answers after a tool call on the last attempt, because a retry no longer repeats the first question.
- **Personal data.** The column is emptied when the decision is saved. `dsar_scrub()` and `retention_scrub()` also empty the texts and results, because an attempt that died can leave them behind. A call whose event was redacted in between is not made with what is left. A data subject export includes the column. A failed save reports the PostgreSQL error code only, because the queue keeps the error of a job and the driver's error lists the values.

## Consequences

- A tool that is not safe to repeat is called at most once per call of the turn. A tool that is safe to repeat may be called more than once.
- After a crash between the call and the save, a person has to check the other system. Weir says so but cannot find out itself.
- An MCP server that wrongly marks a tool as read-only or idempotent can still be called twice.
- Turns in progress during the update have no stored calls. If one of them published a call before the update, it is treated as `calling`.
- If the process dies during the last attempt, nothing picks the turn up again. It stays `running`, its last call stays `calling`, and nobody is told. This was so before, and needs a sweep for abandoned turns.
- Plain contract events were not affected: they commit together with the turn's decision.
