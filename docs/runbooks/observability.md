# Runbook: observability (traces, metrics, dashboards and alerts)

NFR-10, BUILD_PLAN T8.1. Design and trade-offs: ADR 0002 (vendor
neutral telemetry backend).

Steps marked **OWNER** need the owner's cloud or Grafana credentials. Nothing in this repository
applies them automatically, and the local validation never sends data off the machine.

## 1. What is where

| Piece | File | Notes |
|---|---|---|
| Collector, export | `infra/compose/otel-collector.otlp.yaml` | OTLP/HTTP to any backend; adds Postgres, host and span metrics |
| Collector, local only | `infra/compose/otel-collector.yaml` | default; counts telemetry in the collector log, exports nothing |
| Dashboards | `infra/observability/dashboards/*.json` | gateway, engine, queues, providers, postgres (with host and backups) |
| Dashboard source | `infra/observability/build-dashboards.mjs` | edit here, then regenerate the JSON |
| Alert rules | `infra/observability/alerts/weir.rules.yml` | Prometheus rule format; unit tests in `weir.rules.test.yml` |
| Metric catalogue | `infra/observability/metrics.json` | every series the dashboards and alerts read |
| Local check | `infra/observability/validate.mjs` | static checks; `--live` runs the real config against a local LGTM |
| Backup signal | `infra/compose/walg/backup.sh` (`report_success`) | pushes `weir_backup_last_success_timestamp_seconds` |

Signal flow on the host:

```
web, api, engine, sandbox ──OTLP──► otel-collector ──OTLP/HTTP──► backend (Grafana Cloud by default)
walg (nightly backup) ──OTLP JSON──►      │  + postgresql receiver (weir_monitor, pg_monitor only)
                                          │  + hostmetrics (/ and /hostfs/pgdata, CPU, memory, load)
                                          └  + span_metrics (rate, errors, duration per span name)
```

Apps log JSON to stdout (pino); Docker keeps bounded json-file logs (`docker compose logs`). Caddy does
the same, without headers, query strings or the last part of invitation links. Logs are not shipped by
the collector. Exported spans shorten addresses in the same way (`packages/telemetry`). Traces go to the
backend's trace store (Tempo on Grafana).

## 2. Turn on export (OWNER)

### Grafana Cloud (default)

1. **OWNER**: in Grafana Cloud, open the stack, *Connections → OpenTelemetry (OTLP)*. Note the OTLP
   endpoint (`https://otlp-gateway-prod-<region>.grafana.net/otlp`) and the instance ID, and create an
   access policy token with `metrics:write`, `traces:write` and `logs:write`.
2. **OWNER**: in the host's compose `.env` (SSM Parameter Store `compose-env` on AWS, or
   `/opt/weir/config`), set:

   ```
   OTEL_COLLECTOR_CONFIG=otel-collector.otlp.yaml
   OTEL_BACKEND_ENDPOINT=https://otlp-gateway-prod-<region>.grafana.net/otlp
   OTEL_BACKEND_AUTHORIZATION=Basic <base64 of "<instance id>:<token>">
   WEIR_ENVIRONMENT=production
   WEIR_MONITOR_PASSWORD=<openssl rand -hex 32>
   ```

   `printf '%s:%s' "<instance id>" "<token>" | base64 -w0` gives the Basic value.
3. **OWNER**: create the monitoring role (section 3), then deploy (`weir-deploy <tag>`). The deploy
   restarts the collector when its config changed.
4. Check (section 6).

### Self-hosted Grafana, Tempo, Loki, Prometheus or Mimir

Point `OTEL_BACKEND_ENDPOINT` at anything that accepts OTLP/HTTP: Grafana Alloy, another
OpenTelemetry Collector, `grafana/otel-lgtm`, Prometheus 3 with `--web.enable-otlp-receiver` (metrics
only), Honeycomb or Datadog OTLP intake. Use `Bearer <token>` or leave `OTEL_BACKEND_AUTHORIZATION`
empty. Expose it over TLS; the collector reaches it through the `egress` network.

Prometheus or Mimir must keep the default OTLP name translation (`UnderscoreEscapingWithSuffixes`);
the collector already clears units, so names match `metrics.json` exactly.

## 3. The Postgres monitoring role

The collector's Postgres receiver signs in as `weir_monitor`, which holds only `pg_monitor`
(statistics and settings; no SELECT on any table) and at most 5 connections.

* New database: `init/00-roles.sql` creates it on first start when `WEIR_MONITOR_PASSWORD` is set
  in `.env` (passed through to the postgres service) and the `weir-postgres` image was built from
  this commit or later. Set it before the first production deploy (T8.7).
* **OWNER**, existing database (the init scripts ran long ago): create the role by hand, then add
  `WEIR_MONITOR_PASSWORD` to `.env` and deploy. That deploy recreates the postgres container once,
  because its environment changed (a restart of about 30 s): do it in a quiet hour. On the host, in
  `/opt/weir`:

  ```
  read -rs MONITOR_PASSWORD   # paste the same value
  docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d weir -v pw="$MONITOR_PASSWORD" <<'SQL'
  SELECT 'CREATE ROLE weir_monitor' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'weir_monitor')
  \gexec
  ALTER ROLE weir_monitor WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
    INHERIT CONNECTION LIMIT 5 PASSWORD :'pw';
  GRANT pg_monitor TO weir_monitor;
  GRANT CONNECT ON DATABASE weir TO weir_monitor;
  SQL
  ```

  This is the same SQL as the end of `init/00-roles.sql`.
* Rotate: change `WEIR_MONITOR_PASSWORD`, run the `ALTER ROLE ... PASSWORD` line as above,
  redeploy (the collector reads the new value when it restarts).

## 4. Import dashboards and alert rules (OWNER)

Dashboards (any Grafana, 10 or later):

1. *Dashboards → New → Import*, upload each file in `infra/observability/dashboards/`.
2. Pick the Prometheus data source when asked (Grafana Cloud: `grafanacloud-<stack>-prom`). Each
   dashboard has a `Data source` and an `Environment` variable; they link to each other through the
   *Weir* menu.
3. Or by API: `POST /api/dashboards/db` with `{"dashboard": <file>, "overwrite": true}` and a service
   account token with the Editor role.

Alert rules:

* Grafana Cloud (Mimir ruler):
  `mimirtool rules load --address=https://prometheus-prod-<n>-<region>.grafana.net --id=<metrics instance id> --key=<token with rules:write> infra/observability/alerts/weir.rules.yml`
* Self-hosted Prometheus: add the file to `rule_files` and reload. Mimir: `mimirtool rules load`.
* Route `severity=critical` to paging (phone, on-call) and `severity=warning` to a ticket or chat
  channel in Alertmanager or Grafana contact points. **OWNER**: choose the contact points.

Change a dashboard: edit `build-dashboards.mjs`, run `node infra/observability/build-dashboards.mjs`,
commit both. Change a rule: edit `weir.rules.yml` and its test, run `validate.mjs`.

## 5. Validate locally (no credentials, nothing leaves the machine)

```
node infra/observability/validate.mjs           # tests, otelcol validate, promtool check and test
node infra/observability/validate.mjs --live    # plus the real config against a local LGTM stack
node infra/observability/validate.mjs --live --keep   # leave it running: Grafana on 127.0.0.1:13000
```

`--live` starts `docker-compose.observability-test.yml` (project `weir-obs`: Postgres with the repo
init scripts, `grafana/otel-lgtm` in place of Grafana Cloud, and the collector running the unchanged
production `otel-collector.otlp.yaml`), sends the apps' metrics and spans with `smoke/emit.mjs`, runs
backup.sh's `report_success`, waits for one scrape, then checks that every series in `metrics.json`
arrived, that every dashboard query returns data, that the dashboards import, and that the collector
logged no errors. It removes the stack afterwards unless `--keep`.

## 6. Check a live environment

* Collector up: `docker compose ps otel-collector` healthy; `docker compose logs otel-collector`
  shows no `error` lines for `otlp_http/backend` or `postgresql`.
* In Grafana Explore, `weir_events_total{deployment_environment="production"}` and
  `postgresql_backends` return series within two minutes of the deploy.
* Built-in embeddings: `docker compose ps embeddings` healthy. It has no telemetry of its
  own; the engine's `knowledge.retrieve` spans carry `weir.knowledge.mode` (`hybrid` when it answers). If it is
  down, indexing jobs retry and then fail with `embedding_failed`, and agent retrieval falls back to
  word matching (`mode: keyword`) instead of failing replies. Fix with
  `docker compose restart embeddings` (about 1 GB of memory; the model is in the image, so it
  needs no internet), then **Re-index now** any source whose files failed.
* Run `docker compose --profile backup run --rm --no-deps walg` once (or wait for the 02:15 UTC
  timer) and check `weir_backup_last_success_timestamp_seconds` appears; `BackupNeverReported`
  fires until the first backup has been reported.

## 7. Alerts

Thresholds are starting points for the reference host (m7i.xlarge, 4 vCPU). Tune them in the rules
file with its tests.

### QueueBacklogHigh

`pgboss_queue_jobs{pgboss_job_state="ready"}` over 500 (warning) or 5000 (`QueueBacklogCritical`)
for 10 minutes on one queue. Jobs are ready but nobody takes them.

1. Queues dashboard: which queue, and is *Active jobs* at the worker concurrency (busy) or zero
   (stuck or down)?
2. `docker compose ps engine` and `docker compose logs --since 30m engine | grep -i error`.
3. Busy: look for a slow dependency (Providers dashboard latency, *Slowest spans* on Engine). A
   flood of events: Gateway dashboard events by status.
4. Down or wedged: `docker compose restart engine`. Active jobs return to the queue after their
   expiry; runs resume from their checkpoint (memoised steps are not repeated).
5. `agent.shadow` busy after someone started a batch: that is expected (up to 30 tickets per
   batch). Each engine takes `ENGINE_SHADOW_CONCURRENCY` replays at once (1 to 20, default 2);
   raise it in `.env` and recreate the engine to drain faster. Each replay makes several model
   calls at once, so watch the provider's rate limits and the agent's daily budget. Avoid
   restarting the engine mid-batch: a replay in progress waits for its job expiry before it runs
   again.

### EngineMetricsMissing

No `pgboss_queue_jobs` series for 15 minutes: every engine is down or telemetry is broken.
Check `docker compose ps`; if the engine runs, check the collector (section 6) and whether other
`weir_*` series still arrive (if none do, the collector or the backend is the problem).

### ApiErrorRateHigh

Over 5% of API requests returned 5xx for 5 minutes (with more than 6 requests a minute).

1. Gateway dashboard, *API server errors by route*: one route or all?
2. All routes: usually Postgres (Postgres dashboard connections, `docker compose logs postgres`).
3. One route: `docker compose logs --since 15m api | grep '"statusCode":5'`, then the trace in the
   backend's trace view (search by `service.name=weir-api`, status error).
4. After a deploy: roll back with `weir-deploy <previous tag>`.

### ProviderErrorRateHigh

Over 20% of one provider's model calls failed for 10 minutes (and at least 5 failures).

1. Providers dashboard, *Calls by provider and outcome*: the outcome is the error kind.
2. `rate_limit` or `overloaded`: the provider is throttling; agents fall back to the fallback model.
   Check the provider's status page; consider moving agents to the fallback model in Settings.
3. `auth`: a key was revoked or expired. A workspace owner replaces it in Settings, Model providers.
4. `timeout`: compare with the provider's status page; the adapter timeout is 60 s.

### FailedRunsSpike

At least 5 runs failed in 15 minutes and the failure share is over 10% and over three times the
day's share. Engine dashboard shows when it began. Failed runs notify workspace builders (FR-122),
so tenants may already know. Find the flows: Runs page filtered on Failed, or the ledger
`run.finished` entries. Usual causes: a partner endpoint down (http steps), a provider outage
(agent steps), a bad flow version just published (roll the flow back from its Versions tab).

### DiskUsageHigh

The root volume (`/`) or the Postgres data volume (`/hostfs/pgdata`) is over 80% (warning) or 90%
(`DiskUsageCritical`).

* Root: `docker system df`; `docker image prune -a --filter until=168h` removes old release images.
  Container logs are capped at 5 x 50 MB each.
* Data volume: Postgres dashboard *Largest tables*. WAL piling up means archiving is failing
  (`docker compose logs postgres | grep archive`); fix the object store credentials first.
* **OWNER**: grow the EBS volume (`data_volume_size_gb` in Terraform, then `resize2fs` on the host),
  no downtime needed.

### PostgresConnectionsNearLimit

Backends over 80% of `max_connections` (150) for 10 minutes. Check for a connection leak after a
deploy (`SELECT application_name, state, count(*) FROM pg_stat_activity GROUP BY 1, 2;` as
postgres), or more app replicas than the pools allow.

### PostgresMetricsMissing

No Postgres statistics for 15 minutes. Postgres is down (then other alerts fire too) or the collector
cannot sign in: `docker compose logs otel-collector | grep postgresql`. `password authentication
failed` or `role "weir_monitor" does not exist`: section 3.

### BackupTooOld

The last successful base backup is older than 26 hours (`BackupTooOld`), or none has been reported
for 30 hours (`BackupNeverReported`). WAL archiving may still be fine, but point-in-time restore
then has to replay more WAL, and retention cannot advance.

1. `systemctl status weir-walg-backup.timer weir-walg-backup.service` and
   `journalctl -u weir-walg-backup.service --since -2d`.
2. Backup failed: storage credentials or bucket policy (WAL-G prints the S3 error). Run it again by
   hand: `docker compose --profile backup run --rm --no-deps walg`.
3. Backup succeeded but the log says `could not report the backup time to the collector`: the
   collector was down at that moment. Run the backup again or wait for the next night.
4. Restore procedures: `docs/runbooks/restore.md`.
