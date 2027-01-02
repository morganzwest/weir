# ADR 0005: One-command install on one 8 GB server

- **Status:** Accepted
- **Date:** 2026-12-24
- **Requirements:** SPEC §7.1 (runtime containers), SEC-03 (secrets at rest), SEC-05 (sandbox),
  NFR-05 (backups), NFR-06 (availability)
- **Builds on:** ADR 0001 (egress), ADR 0002 (vendor-agnostic infrastructure)
- **Implemented in:** `infra/selfhost/`, `infra/scripts/tests/selfhost-*.sh`,
  `infra/embeddings/Dockerfile`, `.github/workflows/`

## Context

Weir is software people run on their own server. The production stack in `infra/compose` assumes a
16 GB host, a separate data disk, an object store for backups and somebody who prepares env files
by hand. A person trying Weir has one Linux server, perhaps 8 GB and perhaps ARM, and will give it
one command. SPEC.md does not say how that install works, so this ADR does.

It must be safe to run twice, must never lose an encryption key or data, and must need no account,
licence key or service of ours beyond the public files of a release.

## Decision summary

| # | Concern | Decision |
|---|---|---|
| 1 | Packaging | Docker Compose with its own compose file, next to the production one |
| 2 | Delivery | A small `install.sh` that fetches one bundle and checks its SHA-256 |
| 3 | Operation | One bash script, `weirctl`, which is also the installer |
| 4 | Settings | Generated secrets in `.env`, the operator's settings in `app.env`, the key in its own file |
| 5 | First account | A one-time token, `WEIR_SETUP_TOKEN`, in a printed link |
| 6 | Backups | `pg_dump` to one file, without keys; keys exported separately |
| 7 | Updates | Back up, migrate, start; put everything back on failure |
| 8 | Processors | Each image built and tested on its own processor, joined under one tag |
| 9 | Memory | Hard limits of 6.4 GB in total |

## 1. Packaging

| Option | Pros | Cons |
|---|---|---|
| **A. A separate compose file (chosen)** | Readable from top to bottom; can drop the website, second engine, collector and WAL-G; host policy of the production file untouched | Two files can drift |
| B. The production file plus an override | Nothing repeated | Overrides cannot cleanly remove services, networks and required variables; hard to read for the person who runs it |
| C. A Kubernetes chart | Familiar in large companies | Far beyond one 8 GB server |
| D. One image holding everything | One thing to pull | Loses the network and user separation of ADR 0001 and SEC-05 |

**Decision: A.** Drift is caught by `selfhost-test.sh`, which compares users, capabilities, read-only
file systems, networks and environment names of the two files.

The networks of ADR 0001 stay: Postgres is only on `internal`, the sandbox only on `sandbox_net`,
and only Caddy publishes ports. **One rule is not met:** the instance metadata guard (ADR 0001
rule 6) is a host firewall unit, and the installer does not change a stranger's firewall. The
application's own outbound checks still refuse those addresses. On a cloud server, do not attach a
role with permissions to it.

## 2. Delivery

| Option | Pros | Cons |
|---|---|---|
| **A. Short script, then a checksummed bundle (chosen)** | Short enough to read; the script names an exact version; a cut-off download runs nothing, because the work is in a function called on the last line | Script and bundle come from the same place |
| B. Clone the repository on the server | No packaging | Needs git; runs whatever `main` holds |
| C. Distribution packages (`.deb`, `.rpm`) | Signed, familiar | A repository to host and sign for each distribution |

**Decision: A.** The release stamps the version and the bundle's SHA-256 into `install.sh`. That
catches damage and mix-ups, not somebody who controls the release. For that, `SHA256SUMS` and the
images are signed by the release workflow with cosign (keyless, so there is no signing key to lose),
and the guide shows how to check. The installer does not require cosign: demanding another tool
would push people to skip the check altogether.

The site address only redirects to the latest GitHub release, so there is one copy of the file.
The bundle names its registry, so a changed version can be published elsewhere without edits.

## 3. Operation

| Option | Pros | Cons |
|---|---|---|
| **A. One bash script (chosen)** | Present on every supported system; readable; nothing to build per processor | Bash needs care: shellcheck and two test suites are required |
| B. A compiled command | Types, better tests | A second language or a large runtime; a binary to trust for each processor |
| C. A web panel | Friendly | Needs control of Docker, which means root, exposed on the network |

**Decision: A.** `weirctl` needs root, takes a lock so two commands cannot overlap, and refuses to
touch a host managed by `weir-deploy`. If Docker is missing, the installer adds Docker's own
package repository and installs from it.

Checks before anything is written: root, processor, Linux version, memory (7000 MB visible, which is
what an "8 GB" server shows), 20 GB of disk, ports 80 and 443, and DNS for the four names.
`--skip-checks` and `--skip-dns-check` exist because every check is wrong for somebody.

`--local` gives a trial without a domain. It listens on the loopback address only, because it has no
TLS.

## 4. Settings and secrets

`/opt/weir/.env` holds what the installer generated, `/opt/weir/app.env` what the operator chose, and
`/opt/weir/kek/kek` the key-encryption key (`local-file` provider, ADR 0002 §4). The first two are
0600 root; the key is 0440 with the group the containers run as. Keeping generated and chosen values
apart means `weirctl` never has to rewrite a file a person edits.

- Secrets are made on the server with `openssl rand`, and are never printed, logged or put on a
  command line. The one exception is the set-up link (§5).
- An existing key is never replaced. If there is data but no key, or data but no settings, the
  installer stops and says what to put back. A new key beside old data would look healthy and make
  every saved connection unreadable.
- A second run compares and does nothing. An interrupted first run is continued.

## 5. The first account

The installer writes a random 256-bit `WEIR_SETUP_TOKEN`, passes it to the console only, and prints
`https://app.<domain>/setup?token=…`. Whoever opens the link first claims the install; without it, a
stranger who finds a new server could. The console owns the page and decides when the token is spent
(ADR 0004). `weirctl setup-link` shows the link again until an organisation exists.

The token is in a URL, so it could end up in an access log. Caddy's logs leave out query strings,
headers and the last part of invitation links.

## 6. Backups

| Option | Pros | Cons |
|---|---|---|
| **A. `pg_dump` to one file (chosen)** | One file to copy; restores on either processor and on a later Postgres; no other account needed | Loses what happened since the last backup |
| B. WAL-G, as in production | Loses at most a minute | Needs an object store and its credentials before the first start |
| C. Copy the data directory | Fast | Needs Weir stopped; tied to one processor and Postgres version |

**Decision: A. This profile does not meet NFR-05** (at most five minutes lost): what can be lost is
everything since the last backup. Operators who need NFR-05 use `infra/compose`.

A backup never contains the keys, and says so when it is made. `weirctl backup --keys` saves them to
a separate file. Holding one of the two files is then not enough to read saved connections. The cost
is that people must save both, so `doctor` and the guide say it plainly. The backup records a
fingerprint of its key, and a restore with a different key is refused before anything changes.

A restore loads into a second database and swaps by renaming, so a damaged file never touches the
live data, and a restore that does not start is undone.

## 7. Updates

`weirctl update` downloads and checks the new release, pulls its images while Weir still runs, stops
the apps, backs up, migrates and starts. If migration or start-up fails, it puts back the files, the
data and the old version. Backing up after the stop means nothing written in between is lost by going
back. The price is a pause of about a minute, longer with a large database.

An update can also be cut off, by a closed connection or a power cut. Two things deal with that:

- Once the images are there, the update runs in a session of its own and writes to
  `/opt/weir/update.log`. The command only shows that file, so losing the terminal does not matter. The
  update holds the lock until it ends.
- `/opt/weir/.update` holds the old files, the new files and a record of the stage, for root only. The stage
  is written before each step that cannot simply be repeated. The next `restart`,
  `update`, `doctor`, `backup`, `restore` or nightly backup completes the update or goes back first.

| Cut off while | The next command |
|---|---|
| the files change and the backup is made | goes back; the data is unchanged |
| the migrations run | completes it, or goes back with the backup if that fails |
| the new version starts | completes it, and never restores the backup |
| it was going back | goes on going back |

Docker starts stopped containers again when a server restarts. The old version could then write to a
database that is half migrated, and going back would lose what it wrote. So the apps' containers are removed
before the migrations and before a restore. Once the new version starts, Docker may have run it for days
before somebody types a command, so from there an interrupted update only goes forward.

| Option for a lost connection | Pros | Cons |
|---|---|---|
| **A session of its own (chosen)** | Needs nothing new; also survives `sudo`, which kills what it started | Ends if the server is set to kill a user's processes at logout; the record covers that |
| Catch the signals and go back | No log to follow | `docker compose` gets them too, and `sudo` kills the whole group after two seconds |
| A systemd unit | Systemd looks after it | Not every supported system has systemd |

It runs only when asked. Unattended updates would change the software under people's approvals and
audit trail without anybody deciding to. It never moves to an older version.

## 8. x86 and ARM

| Option | Pros | Cons |
|---|---|---|
| **A. Native runner for each processor (chosen)** | The sandbox's native module is compiled and run on real hardware; fast | Twice the jobs; tags need joining |
| B. Emulation on x86 | One job | Very slow for compiled modules; tests under emulation prove less |
| C. Cross-compiling | One fast job | Nothing is run on ARM before release |

**Decision: A.** Every image is built, scanned and pushed as `<version>-<processor>`, a real install
runs on both, and only then are the tags joined and signed. The search model server ships separate
images per processor, so `infra/embeddings/Dockerfile` picks the base with `TARGETARCH`. Images and
installer files are published for version tags only, into a draft release that a person publishes.

## 9. Memory

The starting budget was 6.7 GB. Limits were set from measurement on x86, in a container limited to
8 GB and 4 processors:

| Service | At rest | Highest seen | Limit |
|---|---|---|---|
| Postgres | 62 to 119 MB | 351 MB | 2048 MB |
| Search model | 754 MB | 997 MB | 1280 MB |
| Engine | 120 MB | 196 MB | 1024 MB |
| Console | 85 to 94 MB | 161 MB | 768 MB |
| Sandbox | 54 to 58 MB | 89 MB | 768 MB |
| API | 120 to 130 MB | 178 MB | 512 MB |
| Caddy | 52 MB | 57 MB | 128 MB |
| **Total** | **about 1.3 GB** | | **6528 MB** |

"Highest seen" is the kernel's peak, file cache included, over the load runs below. Nothing was killed
for memory or restarted. The load runs lasted 30 to 75 seconds each, with the scripts of `infra/load`
and fake model providers:

| Load | Result |
|---|---|
| 20 events/s, plus 5 events/s that each start a four-step flow | 95% of requests under 30 ms; none refused |
| 50 events/s, plus 20 events/s that each start a flow, search model busy | All accepted, but about 10 s of waiting. Too much for this server |

So this profile suits a team rather than the full rates of NFR-01 and NFR-02. The runs were short and
on one desktop computer: a long run on a rented 8 GB server is still to be done.
Limits above the measured peak are for what was not measured: large documents in the engine, large
code steps, and a database bigger than its cache.

There is one engine and one code step at a time. Telemetry export is off unless the operator sets an
address for it.

## Consequences

- Anyone with a server and a domain can run Weir without an account with us.
- There are two compose files to keep in step. A new service or setting goes into both, and the test
  fails when a production setting is missing.
- One server is one point of failure. That is within NFR-06.
- Nightly backups and off-server copies followed in ADR 0006. Update notices are still to come.
- Weir needs SMTP or the first-run work of ADR 0004 before anybody can sign in. The installer
  accepts "no email yet" on the assumption that both ship in the same release.
