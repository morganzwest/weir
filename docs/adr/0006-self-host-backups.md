# ADR 0006: Automatic backups and an off-server copy for self-hosted Weir

- **Status:** Accepted
- **Date:** 2026-12-26
- **Requirements:** NFR-05 (backups), NFR-06 (availability), SEC-03 (secrets at rest), FR-95 (redaction), FR-96 (retention)
- **Builds on:** ADR 0001 (egress), ADR 0005 section 6 (one-file backups, keys kept apart)
- **Implemented in:** `infra/selfhost/`, `infra/scripts/tests/selfhost-*.sh`,
  `packages/schemas/src/backup-status.ts`, `packages/core/src/settings/backups.ts`,
  `apps/engine/src/backups-worker.ts`

## Context

`weirctl backup` writes one file to the server it protects. Nobody is reminded to run it, nothing removes
old files, and losing the server loses the backups too. SPEC.md does not say how a self-hosted install
backs up, so this ADR does.

Everything worth saving is in Postgres, uploaded documents included. One database dump is a whole backup.

It has to cost nothing by default, need no account with us, prefer no storage provider, fit an 8 GB
server and never delete the only good backup.

## Decision summary

| # | Concern | Decision |
|---|---|---|
| 1 | Every night | On by default, to the local folder, newest 7 kept |
| 2 | Off-server copy | Optional. restic, to any S3-compatible store or any server over SFTP |
| 3 | Connecting | `weirctl backup connect`, which proves write, read and delete first |
| 4 | Keys | Encrypted before leaving. The keys file gains the backup password |
| 5 | Off-server retention | 35 daily backups |
| 6 | Restore | `weirctl restore --remote --keys <file>` on a blank server. Unfinished work is cancelled unless a person lets it continue |
| 7 | Warnings | `status` and `doctor`, then the console and email |

## 1. Every night

A systemd timer runs at 02:15 UTC, or at the next start if the server was off. Every supported system has
systemd, and `infra/systemd` already works this way. Cron would skip a missed night, and a scheduler in a
container would need control of Docker, which means root.

- The local file is finished and read back first, so a storage problem never costs the local backup. The
  off-server copy has a dump of its own (section 2).
- Nightly files get their own name ending. Clean-up only touches those, only after a new one has been read
  back, and keeps the newest 7 by count, not by age. If backups stop, nothing is removed.
- Backups made by hand, before an update or before a restore are never removed. `doctor` shows the space
  they use.
- A backup stops and fails when 2 GB of disk is left, instead of filling the disk under Postgres.
- `install` and `update` add the timer; `uninstall` removes it. An update leaves a timer that somebody
  turned off alone.

## 2. The tool for the off-server copy

| Option | Pros | Cons |
|---|---|---|
| **A. restic (chosen)** | BSD-2 licence; one 66 MB image for x86 and ARM; encryption cannot be turned off; S3 and SFTP built in; stores only what changed; has its own history, clean-up and checks | Files can only be opened with restic; a lost password cannot be recovered |
| B. rclone with its encryption | MIT; 131 MB; reaches Google Drive, OneDrive and Dropbox as well | Copies files: history, clean-up and checks would be ours to write; a full copy every night; consumer drives need a browser sign-in that can expire unnoticed |
| C. WAL-G, as in production | Loses minutes, not a day; already in the Postgres image; S3 and SSH | Restores only to the same Postgres major version and processor type; gives Postgres internet access it does not have now; if storage stops answering, logs fill the disk until Weir stops |
| D. Plain S3 upload with `curl` and `openssl` | Nothing to download | Our own encryption, large-upload, retry and clean-up code; no SFTP; the riskiest code to write ourselves |

**Decision: A.** restic also speaks Azure, Google Cloud Storage and rclone, so B can be added underneath
later without changing the backup format. C stays the answer for operators who need NFR-05, through
`infra/compose`.

restic runs as a one-shot container that is downloaded only when storage is connected. It joins the
`egress` network only, so the one container that talks to the storage cannot reach the database.

### What was measured

On one x86 desktop, with restic 0.19.1, an S3-compatible store (Versity Gateway) and an SFTP server, all
in local containers:

| Check | Result |
|---|---|
| Back up, restore, compare | Dump identical; 30,000 search vectors identical after loading into an empty database |
| Wrong password | Refused |
| Readable text in the stored files | None found |
| Second night, compressed dump (75 MB) | Storage grew by 25 MB |
| Second night, uncompressed dump (227 MB) | Storage grew by 6 MB |
| Second night, changes scattered over the whole table | Almost a full copy, either way |
| Peak memory of restic | 174 to 470 MB, under a 512 MB limit |

So the off-server copy is made from an uncompressed dump, which restic compresses itself. 470 MB is
close to the limit of 512 MB, so it runs with two threads and an earlier memory clean-up. With a 3 GB file
that peaked at 186 MB instead of 454 MB, and took 38 seconds instead of 24. A real provider over the
internet, ARM and a database of tens of gigabytes are still to be tested.

MinIO, the usual test store, no longer publishes community images. Tests use Versity Gateway (Apache-2.0).

## 3. Connecting storage

`sudo weirctl backup connect` asks:

- **S3:** address, bucket, access key and secret. Region and folder have defaults.
- **SFTP:** address, user and folder. Weir makes its own SSH key and shows the public half to add on the
  other server, then shows that server's fingerprint to confirm. Only the key with that fingerprint is
  trusted, not the server's other keys.

It writes, reads back and deletes a test file, and saves nothing unless all three work. Then it makes the
first copy straight away and says to save the keys file. The answers can also come from the environment,
as with the installer. `weirctl backup disconnect` stops the copies and leaves
the stored ones alone.

Storage credentials and the password live in `/opt/weir/storage/`, readable by root only. They are never printed,
logged or put on a command line, and no Weir service receives them.

**The server can delete what it can write.** Somebody who takes over the server could remove the copies.
restic needs deletion for its lock files and clean-up, so the guide recommends versioning or a recovery
period in the storage itself, where the provider has it, with a key that cannot remove old versions.

## 4. What a person must save

| Option | Pros | Cons |
|---|---|---|
| **A. The keys file gains the backup password and storage address, not the storage access key (chosen)** | Still one file; alone it opens nothing | On a new server, the person signs in to their storage for an access key |
| B. The storage access key goes in as well | One file restores everything | One leaked file gives away everything |
| C. The person chooses a password | Nothing generated | Weak or forgotten passwords |

**Decision: A.** It keeps the rule of ADR 0005: one leaked file is never enough. A backup still never
contains Weir's keys. Every install generates the backup password with its other secrets, whether or not
storage is connected. `doctor` warns when the keys were never exported, or not since they or the storage
changed. It cannot know whether the file was kept.

A restore with a keys file takes over its backup password too, so the new server can go on with the same
storage. A server that already has storage connected keeps its own password.

`app.env` is not in the backup, because it holds the mail password. The backup records the names of its
settings, without values, and a restore on a new server lists the ones to fill in again.

## 5. How long off-server copies are kept

35 daily backups, the figure in NFR-05. They are counted rather than aged, so if a server stops, its last
backups stay.

Longer monthly copies were considered and left out. A redacted person (FR-95) stays readable in older
backups until those are gone, so keeping less is the better default. After a restore, redactions made since
that backup have to be done again; the guide will say so.

Clean-up runs only after a successful upload. One that keeps failing for two days shows in `status` and
`doctor`, because the 35 days are then no longer kept to. Once a week the store is checked and a small part
of it is read back.

## 6. Restore

On a blank server: install Weir, then `sudo weirctl restore --remote --keys weir-keys.env`. It asks for a
storage access key, lists the backups, fetches the chosen one and continues with today's restore: it loads
beside the live data, swaps, and goes back if Weir does not start.

Reading ignores restic's locks. A server lost during a clean-up or a check leaves a lock that nothing else
removes, and it must not stand between people and their copies. A copy read while another server cleans up
is caught by the checksum of the dump. Writing respects locks: `weirctl` removes those older than 30 minutes.

The new server only reads until somebody runs `backup connect` on it. Copies are grouped by domain, so a
Weir that moved carries on its own series. Two servers with one domain must not both be connected to the
same folder: they would share the 35 days.

### Work that was unfinished in the backup (added 2027-01-02)

The dump holds the job queue too. Runs, agent turns, approvals and messages that were under way when it
was made would go on after a restore, although they may have been finished since. That can send a message
or a request twice.

| Option | Pros | Cons |
|---|---|---|
| **A. Ask, and cancel without an answer (chosen)** | Nothing runs twice unless a person says so; every cancelled run, approval and turn says why, in Weir and in the ledger | A restore right after a backup also stops work that could safely go on |
| B. Hold the work in Weir until somebody releases it | The choice can be made for each run | A new state for runs, turns and approvals, in the engine and the console, for a rare event |
| C. Empty the job queue | One statement | Runs stay "running" for ever, and nothing says why |

**Decision: A.**

- `weirctl restore` counts the work after loading the backup and before it replaces the live data, and
  asks. `--unfinished cancel|continue` answers in advance. Without a terminal, without an answer or if
  the count fails, it cancels.
- Cancelling runs in the engine's image, after the migrations and before the engine starts, through the
  same code as a person's cancel. Runs and approvals end with a ledger entry; agent turns are settled as
  skipped. If it fails, the restore is undone.
- Messages of hand-offs are marked as not sent. Queued alerts (email, browser, Teams) are deleted: the job
  is all there is of them, so they leave no ledger entry.
- Flow schedules start from the moment of the restore (ADR 0010), also when nothing was unfinished. With
  `continue` they keep the backup's place, and a flow runs once for the latest time since.
- Regular jobs continue. So do agent tests and shadow runs, which change nothing outside Weir.
- What other systems hold is not rolled back. HubSpot messages newer than the backup are read again, as
  new ones, and may be answered again.

## 7. Knowing when it stops

`status` and `doctor` show the age and result of the last local and off-server backup, and warn after a
failure or after 26 hours. Nobody runs those commands daily, so Owners and Admins are also told in the
console and by email.

- **One source.** `weirctl` writes `/opt/weir/status/backups.json`: times, a short fixed reason and the
  name of the storage, never a secret. It has a folder of its own because the backups folder is closed to
  the apps. It is mounted read-only into the console and the engine, and exists on no other profile, where
  nothing is shown.
- **Console.** A card on Settings, General, and a red notice on every page until a backup works again.
  There are no buttons: the console cannot start a backup or change storage, because that would need
  control of the server.
- **Limits.** The apps cannot see that a run is still going, so they call an off-server copy missed after
  34 hours: 26, and the 8 a run may take.
- **Email.** The engine checks every 15 minutes. One email when something new stops working, one when
  everything works again, no daily repeats. "Works again" needs a newer backup: turning nightly backups
  off or disconnecting the storage sends nothing. Without SMTP it does not check, so people are told once email
  is set up.
- **What was already told** is the last `backup.failed` or `backup.recovered` entry in the ledger of the
  primary workspace. A table would be one more thing to migrate and isolate, and memory would repeat the
  email after every restart. These two entry types are an addition to SPEC §6.6.

A server that is completely down cannot send a warning. That needs a monitor somewhere else.

## Consequences

- Up to a day of work can be lost, so this profile still does not meet NFR-05.
- A new install is backed up without anybody doing anything. Until storage is connected, `doctor` says
  that the backups are on the same server.
- `infra/selfhost` gains a pinned third-party image and two systemd units to keep up to date.
- Losing both the server and the keys file means the off-server copies cannot be opened. Nobody can help.
