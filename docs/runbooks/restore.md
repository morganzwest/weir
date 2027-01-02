# Runbook: backup restore and the monthly restore drill

Targets (NFR-05): RPO ≤ 5 min (continuous WAL archiving, `archive_timeout = 60`), RTO ≤ 2 h,
nightly base backup at 02:15 UTC, 35 days of backups.

Steps marked **OWNER** need the owner's cloud credentials or production access. Nothing in this
repository applies them automatically.

## 1. What the drill proves

`infra/scripts/restore-drill.sh` (provider neutral; needs Docker, the `weir-postgres` image and read
access to the backup store):

1. **fetch**: `wal-g backup-fetch` of the latest base backup (or `DRILL_BACKUP_NAME`) into a new volume;
2. **recover**: starts Postgres with `recovery.signal` and `restore_command = wal-g wal-fetch %f %p`,
   replays every archived WAL segment (or up to `DRILL_RECOVERY_TARGET_TIME`) and promotes. The drill
   copy runs with `archive_mode = off`: it never writes to the backup store;
3. **smoke**: `vector` and `pgcrypto` present, Drizzle migrations recorded, public tables with row
   level security, the pg-boss schema, `weir_app` sees no ledger rows without a tenant (RLS
   intact), and `DRILL_EXPECT_SQL` when given;
4. **RTO**: seconds from the outage start to passing smoke checks; pass at ≤ 7,200 s;
5. **amcheck**: `pg_amcheck` on heap and B-tree indexes, after the RTO is recorded.

Result: one JSON line `restore_drill_result {...}` (counts, timings, backup name; never row data),
also written to `DRILL_RESULTS_DIR`. Exit code 0 means pass.

| Field | Meaning |
|---|---|
| `rto_seconds` / `rto_met` | outage start to passing smoke checks; against `rto_target_seconds` |
| `fetch_seconds`, `recovery_seconds` | base backup download and WAL replay |
| `last_replayed_at`, `data_age_seconds` | newest transaction recovered; outage start minus that. An RPO indicator: on a quiet night it is naturally large |
| `checks` | the smoke check counts |
| `failure` | fixed text naming the step that failed |

## 2. Local drill (any laptop, no cloud)

```
pnpm infra:up                                   # dev stack (builds weir-postgres:16-dev)
bash infra/scripts/restore-drill-local.sh       # about a minute
```

It copies the dev database (`SOURCE_CONTAINER`, default `weir-dev-postgres-1`; the gate stack's
Postgres container works too) into a throwaway Postgres that archives WAL with WAL-G exactly as
production, to a filesystem store in a Docker volume. It takes a base backup, writes a marker row
**after** the backup and archives that segment, destroys the source, then runs `restore-drill.sh`: the
restore must contain the marker (WAL replay, not only the base backup) and the same table and ledger
counts. `DRILL_KEEP=1` keeps everything for inspection. Nothing is written to the dev database.

Last local run (2026-12-06, dev database of 54 tables and 933 ledger entries): **pass**, RTO 21 s
(fetch 11 s, recovery 1 s), data age 3 s, amcheck pass.

## 3. Monthly drill on AWS (fresh instance)

`infra/terraform/providers/aws/restore-drill.tf` (off by default) creates a launch template, a drill
role that can only read `walg/*`, write `drill-results/*` and pull `weir-postgres`, a security group
with no inbound rules and an EventBridge Scheduler schedule (first Sunday of each month, 04:30 UTC). Each
run launches a **new** instance that installs Docker, pulls the image, runs the drill with the clock
started at kernel boot, uploads the result to `s3://<backup bucket>/drill-results/<environment>/` and
powers off (terminate on shutdown). A hard stop powers it off after 240 minutes whatever happens.

Enable (**OWNER**):

1. In the environment's `*.tfvars`:
   ```
   restore_drill_enabled        = true
   restore_drill_postgres_image = "<account>.dkr.ecr.eu-west-2.amazonaws.com/weir-postgres:16"  # = IMAGE_PREFIX/weir-postgres:POSTGRES_TAG
   ```
   Optional: `restore_drill_instance_type` (default `m7i.large`), `restore_drill_volume_size_gb`
   (default data volume + 40), `restore_drill_schedule`, `restore_drill_schedule_enabled`.
2. `terraform plan -var-file=<env>.tfvars` and check that only `restore_drill` resources are added;
   then `terraform apply`.
3. Run the first drill by hand rather than waiting for the schedule:
   ```
   aws ec2 run-instances --launch-template LaunchTemplateId=$(terraform output -raw restore_drill_launch_template_id)
   ```
4. Watch it: `aws ec2 get-console-output --instance-id <id> --latest` (the drill log is also at
   `/var/log/weir/restore-drill.log` through Session Manager if you attach a profile for it).
5. Read the result:
   ```
   aws s3 ls s3://<backup bucket>/drill-results/<environment>/
   aws s3 cp s3://<backup bucket>/drill-results/<environment>/<drill id>.json -
   ```
6. Add the run to the log in section 6. Total RTO for the record = `rto_seconds` + about 60 s of EC2
   launch before the kernel starts (not measurable from inside the instance).

Cost: an `m7i.large` for well under an hour plus a short-lived gp3 volume, once a month.

## 4. Other providers (Hetzner, any VM): systemd timer

On a separate small drill host (preferred) or, at idle priority, on the production host (**OWNER**):

```
install -d -m 0755 /usr/local/lib/weir /etc/weir
install -m 0755 infra/scripts/restore-drill.sh /usr/local/lib/weir/restore-drill.sh
install -m 0600 restore-drill.env /etc/weir/restore-drill.env
install -m 0644 infra/systemd/weir-restore-drill.service infra/systemd/weir-restore-drill.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now weir-restore-drill.timer
systemctl start weir-restore-drill.service      # first drill now
journalctl -u weir-restore-drill | grep restore_drill_result
```

`restore-drill.env` holds `DRILL_IMAGE` and the WAL-G storage settings from the production `.env`
(`WALG_S3_PREFIX`, `AWS_ENDPOINT`, `AWS_S3_FORCE_PATH_STYLE`, `AWS_REGION`, `WALG_LIBSODIUM_KEY` if the
backups are encrypted client-side). Use **read-only** storage keys for the drill where the store allows
them. On the production host, check there is disk for one more copy of the database.

## 5. Real restore (disaster recovery)

Use this when the production database is lost or corrupt. Same mechanism as the drill, on the real
host. Every step is **OWNER**.

1. **Stop writes and isolate the old primary.** If the old host still runs, stop Postgres there
   (`docker compose stop postgres`) or stop the instance. Two primaries archiving to one prefix would
   mix timelines.
2. **Pick the target.** Latest (default) or a point in time before the damage (`recovery_target_time`,
   UTC). List the base backups and note the name of the one to restore (the newest one finished
   before the target time):
   `docker compose --profile backup run --rm --no-deps --entrypoint wal-g walg backup-list`
   (the `walg` service's own entrypoint takes a backup and runs retention, so always override it).
   Step 4 fetches that name, never `LATEST`: anything that pushes a backup in the meantime would
   change what `LATEST` means.
3. **Get a host.** Either the same host with an empty data directory, or a new one. On a new host,
   keep the fresh, empty cluster away from the production archive until step 4, because its WAL
   segment names (timeline 1 from `000000010000000000000001`) are the same as production's:
   1. `terraform apply` the provider stack (a new data volume). As soon as the host boots, before
      any deploy: `systemctl disable --now weir-walg-backup.timer`, so no nightly base backup of
      the empty cluster lands in the production prefix.
   2. In the config source (`/weir/<env>/compose-env` in SSM, or `/opt/weir/config/compose-env`)
      set `WALG_S3_PREFIX` to a scratch prefix under the production one, for example
      `s3://<backup bucket>/walg/dr-scratch` (the instance role may write under `walg/`, and WAL-G
      never reads it as part of the production archive).
   3. Deploy the current release (`weir-deploy`), which starts Postgres on the empty volume and
      archives to the scratch prefix; stop the apps and Postgres again:
      `docker compose stop caddy web api engine sandbox postgres`.
   4. Put `WALG_S3_PREFIX` back to the production prefix in the config source and in
      `/opt/weir/.env` (step 4 and every later deploy read it from there), then
      `systemctl enable --now weir-walg-backup.timer`.

   The compose file also sets `WALG_PREVENT_WAL_OVERWRITE=true`, so a WAL segment that already
   exists in the archive with different contents is never replaced, whatever pushes it.
4. **Fetch the base backup** into the data directory (as root in `/opt/weir`). Replace
   `BACKUP_NAME` with the name from step 2. The data mount root (`/mnt/pgdata`) is owned by root, so
   the empty `pgdata` directory is created as root first, then filled as `postgres`:
   ```
   mv /mnt/pgdata/pgdata /mnt/pgdata/pgdata.empty-$(date +%s)        # keep, never delete in the middle of an incident
   # The postgres service, not walg: it has the read-write data mount, WAL-G settings and egress.
   docker compose run --rm --no-deps --user root --entrypoint sh postgres -c \
     'install -d -o postgres -g postgres -m 0700 "$PGDATA"'
   docker compose run --rm --no-deps --user postgres --entrypoint sh postgres -c \
     'wal-g backup-fetch "$PGDATA" BACKUP_NAME && touch "$PGDATA/recovery.signal" \
      && printf "%s\n" "restore_command = '"'"'wal-g wal-fetch %f %p'"'"'" "recovery_target_timeline = '"'"'latest'"'"'" >> "$PGDATA/postgresql.auto.conf"'
   ```
   For a point in time also append `recovery_target_time = '2026-12-01 03:00:00+00'` and
   `recovery_target_action = 'promote'`.
5. **Recover.** `docker compose up -d postgres` and follow `docker compose logs -f postgres` until
   "database system is ready to accept connections" after "archive recovery complete". Postgres then
   archives the new timeline to the same prefix, which is what we want.
6. **Clean up the recovery settings:**
   `docker compose exec postgres psql -U postgres -c "ALTER SYSTEM RESET restore_command" -c "ALTER SYSTEM RESET recovery_target_timeline"`
   (and `recovery_target_time`, `recovery_target_action` if set), then
   `docker compose exec postgres psql -U postgres -c "SELECT pg_reload_conf()"`.
7. **Smoke test** with the drill's checks (the queries in step 3 of `restore-drill.sh`), then, once
   the apps are up (step 9), "Verify ledger integrity" from the command palette or the Ledger page.
8. **Decide about unfinished work, before the engine starts.** Runs, agent turns, approvals and
   messages that were under way at the recovered moment are still queued. Anything that finished after
   that moment would run a second time, and overdue steps run at once. So does a flow with a schedule:
   it runs once for the latest time since that moment, even if it ran then.
   - To cancel them (the safe choice, and the right one after recovering to an earlier point in time):
     `docker compose run --rm --no-deps engine --enable-source-maps dist/cancel-unfinished.js`. The
     runs then show "Cancelled after a restore", with a ledger entry each. Flow schedules start from now. It prints how many it
     cancelled and can be run again after an error. Regular jobs continue.
   - To let them continue, skip this step. With the latest recovery point, at most the last few
     minutes can repeat.

   `weirctl restore` on a self-hosted server asks this question itself (ADR 0006, section 6).
9. **Start the apps:** `docker compose up -d`; check `/health`, sign in, open Runs and Ledger.
10. **Take a fresh base backup at once:** `systemctl start weir-walg-backup.service`.
11. Record the incident RTO in section 6 and write the post-incident review.

## 6. Drill log

| Date (UTC) | Environment | Where | Backup | RTO | Data age | Result | By |
|---|---|---|---|---|---|---|---|
| 2026-12-06 | dev copy | local Docker, filesystem store | base_000000010000000000000003 + WAL | 21 s | 3 s | pass | T8.5 build |

## 7. When a drill fails

The `failure` field names the step. Typical causes:

| failure | Look at |
|---|---|
| `wal-g backup-fetch failed` | storage settings and permissions; does `wal-g backup-list` show backups? Is the nightly backup running (T8.1 BackupTooOld alert)? |
| `the restored server stopped during recovery` | the log tail printed above the result: a missing WAL segment (archive gap) or a missing extension in the image |
| `recovery did not finish within the RTO target` | WAL volume since the last base backup; instance size and disk throughput |
| smoke check failures | the image tag (it must match production), migrations, RLS |
| `pg_amcheck reported corruption` | treat as an incident: the backup holds corrupt pages; compare with production at once |

A failed drill is a P2 incident: fix it and run the drill again within a week.
