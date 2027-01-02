# ADR 0010: when a schedule trigger runs

- **Status:** Accepted. The organisation's owner chose what happens to missed times.
- **Date:** 2027-01-02
- **Requirements:** FR-20 (scheduler events), FR-22 (gateway), FR-66 (published versions), FR-69 (pause), SEC-01 (tenancy), SPEC §7.3 (`schedule.tick`)
- **Decisions this builds on:** the cron grammar has five numeric fields; the New flow dialog shows the next times in the organisation's time zone; the gateway has an idempotency key per flow and scheduled minute

## Context

A flow could be published with a schedule, but nothing ran it. SPEC.md names the job, `schedule.tick`, every minute, and says that it publishes due triggers. It does not say which time zone counts, what a clock change does, or what happens to times that pass while Weir is not running.

## Options for missed times

| Option | For | Against |
|---|---|---|
| A. Leave them out | Nothing runs late | An update at the wrong minute loses a day's run without a word |
| B. Run each of them | Nothing is lost | A flow that runs every five minutes runs 288 times after a day of downtime |
| **C. One run, for the latest missed time** | A daily flow still runs, and there is never a flood | It can run much later than planned |

## Options for remembering what ran

| Option | For | Against |
|---|---|---|
| A. Look at the current minute only | Nothing stored | Cannot know what was missed |
| B. One "last tick" time for the install | One row | A flow that fails is forgotten, and a resumed flow looks as if it had missed times |
| **C. A time per trigger** | Each flow fails, waits and resumes on its own | One more column, which some changes must reset |

## Decision

Option C in both tables, in migration 0080: `flow_triggers.scheduled_through`. The schedule's times up to there are dealt with.

- **Every minute** the job lists the active flows with a published schedule through `schedule_targets()`, which returns IDs only. It reads each organisation's flows in its own tenant context and publishes an event for each flow that is due.
- **Missed times** get one run together, for the latest of them. There is no age limit.
- **Once per time.** `scheduled_through` moves in the transaction that stores the event. A second engine or a repeated job finds nothing due and stores nothing. If publishing fails, the flow is still due a minute later. If the gateway refuses the event, it is stored as blocked with its reason and is not tried again.
- **`event.data.firedAt`** is the scheduled time, not the time the event was published.
- **Time zone.** The organisation's, as in the New flow dialog. Both use `cron-parser`. A daily time that the spring change skips runs an hour later by the clock. A daily time that the autumn change repeats runs once.
- **What is not a missed time.** The schedule starts from now when a flow is published with a new or changed schedule, when it is resumed, when its workspace is restored from the archive, when a backup is restored, and when the organisation's time zone changes. Publishing other changes keeps its place.

## Consequences

- Schedule flows that were published before this release start to run after the update. They start at the time of the update and catch nothing up.
- A schedule can start a run long after its time, for example when a server was off for a week. A flow for which that is wrong can compare `event.data.firedAt` with the current time, or be paused.
- After a backup is restored, `scheduled_through` is as old as the backup, and a time since then may have run before the restore. `weirctl restore` therefore starts the schedules from now, together with cancelling unfinished work (ADR 0006, section 6). If the operator lets unfinished work continue, each schedule that was due since the backup runs once.
- The engine must run for schedules to run. Nothing warns about a schedule that is late.
- A schedule that the cron grammar allows but that never comes, such as 30 February, never runs. The dialog shows no next times for it.
