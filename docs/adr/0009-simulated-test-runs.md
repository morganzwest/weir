# ADR 0009: Test runs simulate changes by default

- **Status:** Accepted
- **Date:** 2027-01-02
- **Requirements:** FR-67 (test run), FR-61 (step types), FR-78 (run page), SPEC §7.5 (`weir.fetch`)
- **Changes:** FR-67 in SPEC.md
- **Implemented in:** `packages/schemas/src/test-run.ts`, `packages/engine/src/handlers/http.ts`,
  `packages/engine/src/handlers/record.ts`, `packages/engine/src/connection-fetch.ts`,
  `packages/core/src/flows/test-run.ts`

## Context

A test run already did not publish events, send messages, hand off or call connector tools that change
data. HTTP steps, record steps and `weir.fetch` in code steps did run for real. Testing a flow that
writes to a live booking system changed that system, and the setup guide said the opposite.

## Decision

Each test run has one of two effects:

- **Simulate changes**, the default. HTTP requests other than GET (and HEAD), record create, update and
  delete, and the same requests through `weir.fetch` are checked and recorded, but not sent. Reads are
  sent, so the flow works with real data.
- **Run for real**, a choice per test run in the dialog. These steps then work as in a live run. The
  steps that were never sent in a test run still are not.

### Where the choice is kept

| Option | For | Against |
|---|---|---|
| A column on `runs` | Easy to query | A migration, and every place that starts a run must copy it |
| A setting of the flow | Nothing to choose each time | One person's "real" would silently apply to everyone's next test |
| **`meta.testEffects` on the trigger event** | No migration; already reaches every run the event starts | Read from the event, not the run |

Only the value `real` is stored. An event without it is simulated, so a path that forgets to pass the
choice on does not change other systems.

### What follows the choice

- Other live flows that start on the same event run as tests, as before, and with the same choice.
- Flows started by a Run flow or For each step take the choice of the run that calls them.
- Replaying a run uses the same event and so the same choice. Sending an event again makes a new event
  without it, which is simulated. So are test deliveries of webhooks.

### What a simulated step gives

- An HTTP step returns `{ dryRun: true, status: 200, headers: {}, body, latencyMs: 0 }` and a record step
  its usual flag with `dryRun: true`. The body or the record comes from the step's optional
  `sampleResponse`, so later steps have something to work with. The inspector offers the last real
  response a test run got.
- `weir.fetch` answers `{ status: 200, headers: {}, body: {}, simulated: true }`. Code can check
  `simulated`.
- The step's input shows the request with header names only. Values of connection credentials are never
  there. For a code step the input lists the simulated calls, each body cut at 4,000 characters.
- The run page marks the step as simulated.

The check that stops a `weir.fetch` call is in the engine, and the capability token says whether to
simulate. Code in the sandbox cannot change that.

## Consequences

- **Test runs do less than before.** Somebody who used a test run to write to another system now has to
  choose "Run for real". The release notes must say so.
- A step that reads back what a simulated step wrote does not find it.
- Without a sample response, later steps read empty values, and a condition may take another branch than
  in a live run.
- Some services change data on a GET request. Weir cannot know that, and sends it.
- A sample response is saved with the flow and its versions. The inspector asks people to leave out
  personal details.
- The public API and the command-line tool cannot start test runs, so they have no option for this. If
  they get one, it must use the same default.
