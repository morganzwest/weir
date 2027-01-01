# Dependency and image scan triage

- **Task:** BUILD_PLAN T8.4 · **Requirement:** SEC-11 (no critical vulnerabilities at release)
- **Scanned:** 2026-12-06, branch `phase-8`. `pnpm audit` (all workspace packages, production and development) and Trivy (`aquasec/trivy:latest` in Docker, `--scanners vuln --severity HIGH,CRITICAL`) on the images built from this tree: `weir-console`, `weir-api`, `weir-engine`, `weir-sandbox`, `weir-postgres`.
- **CI gate (unchanged):** `pnpm audit --audit-level critical` and Trivy `severity: CRITICAL, ignore-unfixed: true` per image, exceptions only in `.github/.trivyignore.yaml` with a statement and an expiry (`.github/workflows/ci.yml`).
- **Re-run:** `pnpm audit`; `docker run --rm -v /var/run/docker.sock:/var/run/docker.sock aquasec/trivy:latest image --scanners vuln --severity HIGH,CRITICAL <image>`. Update this file whenever an entry changes status.
- **Updated:** 2027-01-01 for the move to `gcr.io/distroless/nodejs24-debian13` (issue #11). Only the `libssl3` rows changed; no new full scan was made.
- **Updated:** 2027-01-01 for testcontainers 12.2.4 (issue #12), which no longer uses archiver. Only the four `glob` and `minimatch` rows changed; no new audit was made.

Status values: **Fixed** (changed in this task), **Not applicable** (the vulnerable code is not reachable in Weir; reason given), **Accepted until** (a date by which it must be fixed or re-reviewed), **Upstream** (no fixed version exists; re-checked on every CI run because `ignore-unfixed` lets it pass only while no fix exists).

## 1. `pnpm audit`

Result: 0 critical, 0 high, 5 moderate, 0 low. All five are in development-only tooling; none is in a production image (the images are built with `pnpm deploy --prod`, without the one dev tool that once leaked into them).

| Advisory | Package and path | Severity | Status |
|---|---|---|---|
| GHSA-67mh-4wv8-2f99 esbuild dev server answers cross-origin requests | `esbuild@0.18.20` via `drizzle-kit > @esbuild-kit/esm-loader > @esbuild-kit/core-utils` | Moderate | Not applicable: Weir never runs esbuild's `serve`; drizzle-kit runs only on developer machines for `db:generate`. Removed from the api and engine images (Fixed). Re-check when drizzle-kit drops `@esbuild-kit` (1.0) |
| minimatch ReDoS via globparts amplification | `minimatch` via `testcontainers > archiver > archiver-utils > glob` | Moderate | **Fixed** (2027-01-01): testcontainers 12.2.4 no longer uses archiver, so `minimatch` is gone from the lockfile |
| minimatch `escape()` mismatch | same path | Moderate | **Fixed** (2027-01-01): gone from the lockfile in the same way |
| glob AbortSignal cancellation bypass | `glob` via `testcontainers > archiver` | Moderate | **Fixed** (2027-01-01): gone from the lockfile in the same way |
| glob absolute `ignore` bypass with braces in `cwd` | `glob` via `testcontainers > archiver` | Moderate | **Fixed** (2027-01-01): gone from the lockfile in the same way |

Until then, overrides to newer major versions of glob and minimatch were considered and rejected: archiver-utils called the glob 10 API, and forcing glob 13 risked breaking Testcontainers' build-context upload for a finding that could not be reached.

## 2. Images: before this task

| Image | Finding | Severity (count) | Status |
|---|---|---|---|
| api, engine | Go stdlib in `node_modules/esbuild/bin/esbuild` (Go 1.20.7) and `node_modules/drizzle-kit/node_modules/esbuild` (Go 1.23.12): CVE-2024-24790, CVE-2025-68121 and others | CRITICAL (2 to 3 per binary), HIGH (25 to 29 per binary) | **Fixed**: better-auth's optional `drizzle-kit` peer was deployed with its esbuild and tsx; nothing loads them at runtime, so `apps/api/Dockerfile` and `apps/engine/Dockerfile` delete `drizzle-kit`, `@esbuild-kit`, `esbuild`, `@esbuild` and `tsx` from the deployed `node_modules`. Rebuilt and rescanned: no Go binaries left; the api starts and listens, the engine loads every module and stops only at its config check (no database in the smoke test) |
| web, api, engine, sandbox | `libssl3 3.0.18-1~deb12u2` in `gcr.io/distroless/nodejs22-debian12`: CVE-2026-31789 | CRITICAL (1) | **Fixed** (2027-01-01): the images now run on `nodejs24-debian13`, which has `libssl3t64 3.5.10-1~deb13u1` (Debian 13 fixed it in 3.5.5-1~deb13u2), so its entry in `.github/.trivyignore.yaml` is gone. It affected 32-bit platforms only |
| web, api, engine, sandbox | `libssl3`: CVE-2026-28387, -28388, -28389, -28390, -45447, -84782 | HIGH (6) | Not applicable: Node.js statically links its own OpenSSL (3.5.9 in Node 22, `process.versions.openssl`; `ldd node` shows no libssl), so the system `libssl3` is never loaded by any Weir process. Rebuilding with `--pull` on 2026-12-06 still gives `debian 12.13` with 3.0.18, so the fix awaits a distroless release; CI picks it up on the next build because bases are not pinned by digest. Since 2027-01-01 the images no longer contain this package: Debian 13 has `libssl3t64` 3.5.10 |
| sandbox | esbuild 0.28 (needed at runtime to compile code steps) | none | Clean: current Go toolchain |
| postgres | `gosu` Go stdlib (Go 1.24.6): CVE-2025-68121 and 25 HIGH | CRITICAL (1), HIGH (25) | Not applicable: gosu only drops privileges in the entrypoint and does no networking or TLS; CVE-2025-68121 already in `.trivyignore.yaml` until 2027-04-01 (reviewed 2027-01-01: gosu 1.20, the newest release, is still built with Go 1.24.6). Fixed when gosu is released with Go 1.24.13 or newer and the base image has it |
| postgres | `libsqlite3-0` (1 CRITICAL, 5 HIGH), `libxml2` (1 CRITICAL, 6 HIGH), `zlib1g` (1 CRITICAL, no fix) and Kerberos, util-linux, systemd, perl, ncurses (HIGH, no fix) | CRITICAL (3), HIGH (~60) | Upstream: no fixed Debian 12 package yet, so CI passes them under `ignore-unfixed`. Not reachable in practice: Postgres is not built with libxml or sqlite in any code path Weir uses (no `xml` columns or functions, no extensions using sqlite); Postgres listens only on the compose network, and only password (SCRAM) authentication is configured, so the Kerberos libraries are never used |
| postgres | `libpam*`, `libzstd1`, `zstd`, `zlib1g` (one CVE) with Debian fixes | HIGH | Upstream image: fixed when `pgvector/pgvector:0.8.7-pg16-bookworm` is rebuilt; re-checked by CI. Accepted until 2027-02-01, after which `infra/postgres/Dockerfile` adds `apt-get upgrade` for the listed packages if the base is still stale |
| postgres | `wal-g` binary reported as `v0.0.0-…+dirty` with a fix in "1.1" | HIGH (1) | Not applicable: false match. The image installs the pinned WAL-G v3.0.10 release (checksum-verified); Trivy cannot read its module version |

## 3. Images: after this task

| Image | CRITICAL (with a fix, not ignored) | HIGH | Notes |
|---|---|---|---|
| web | 0 | 6 (libssl3, not applicable) | |
| api | 0 | 6 (libssl3, not applicable) | Go binaries removed |
| engine | 0 | 6 (libssl3, not applicable) | Go binaries removed |
| sandbox | 0 | 6 (libssl3, not applicable) | |
| postgres | 0 | upstream Debian packages | see §2 |

No CRITICAL finding with an available fix remains, so the CI gate passes and SEC-11 holds.

## 4. Where new findings appear

Since 2027-01-01 (issue #10), high and critical findings are also reported in **Security > Code scanning**, which only people with write access can read. The repository is public, so never copy a finding that is not triaged yet into an issue, a pull request or a workflow log.

| Category in code scanning | What is scanned | When | Findings without a fix |
|---|---|---|---|
| `trivy-release-<image>-<processor>` | Published images of the latest release | Weekly (`security-scan.yml`) | Included |
| `trivy-main-<image>-<processor>` | Images built from `main` | Every push to `main` (`ci.yml`) | Left out |
| `pnpm-audit` | npm dependencies of `main` | Weekly, and when `pnpm-lock.yaml` changes on `main` (`security-scan.yml`) | Included |

CodeQL (`codeql.yml`) reports problems in the code itself in the same place. An alert closes by itself once no scan finds it any more, so one that is fixed on `main` stays open until a release has the fix. When a finding does not apply, dismiss its alert with the reason and add it to the tables above.
