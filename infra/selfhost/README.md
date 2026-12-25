# Run Weir on your own server

Everything runs on one Linux server with Docker. All features are free; there are no licence keys.

> **Early preview.** Weir is new. Keep backups away from the server, and try it before you depend on it.

## What you need

| | |
|---|---|
| Server | 8 GB of memory, 2 processor cores (4 suggested), 20 GB of free disk space (40 suggested) |
| System | Ubuntu 22.04 or later, or Debian 12 or later, on x86 or 64-bit ARM. Others may work if Docker is already installed |
| Network | Ports 80 and 443 open to the internet |
| Domain | Four DNS records pointing at the server: `app.`, `api.`, `hooks.` and `mcp.` under a name you choose, such as `weir.example.com`. The name itself is not used, so it can keep its own website |
| Email | Any SMTP server. You can add it later |

Use a server that does nothing else important. Weir needs ports 80 and 443 to itself.

## Install

```sh
curl -fsSL https://weir.morganwest.me/install.sh | sudo sh
```

It checks the server and DNS, asks for the domain and email settings, installs Docker if it is
missing, creates every password and the encryption key, starts Weir and prints a link that creates
the first account. That link works once: treat it like a password until you have used it.

Running it again changes nothing. If it stopped half way, running it again continues.

### Download, check, then run

The installer is a short script that downloads one bundle and checks it against a checksum written
into the script. To look before you run, take both from the
[release page](https://github.com/morganzwest/weir/releases/latest):

```sh
curl -fsSLO https://github.com/morganzwest/weir/releases/latest/download/install.sh
curl -fsSLO https://github.com/morganzwest/weir/releases/latest/download/SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS
less install.sh
sudo sh install.sh
```

The checksums prove the files arrived intact. To prove that this project's release workflow made
them, check the signature too, with [cosign](https://docs.sigstore.dev/cosign/system_config/installation/):

```sh
curl -fsSLO https://github.com/morganzwest/weir/releases/latest/download/SHA256SUMS.sigstore.json
cosign verify-blob --bundle SHA256SUMS.sigstore.json \
  --certificate-identity-regexp '^https://github.com/morganzwest/weir/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com SHA256SUMS
```

### Try it without a domain

```sh
curl -fsSL https://weir.morganwest.me/install.sh | sudo sh -s -- --local
```

Weir then answers on `http://localhost:8080` (console) and `http://localhost:8081` (API), on that
machine only. The installer prints an `ssh -L` command for reaching it from your own computer.
Webhooks from other services cannot reach a trial. To move to a domain later, start again with a
normal install and restore a backup into it.

### Without questions

```sh
curl -fsSL https://weir.morganwest.me/install.sh |
  sudo SMTP_URL='smtp://user:password@smtp.example.com:587' EMAIL_FROM='Weir <weir@example.com>' \
  sh -s -- --domain weir.example.com --yes
```

| Option | Meaning |
|---|---|
| `--domain <name>` | the name Weir's four addresses go under |
| `--local` | a trial without a domain |
| `--yes` | never ask; install Docker if it is missing |
| `--skip-dns-check` | install before DNS is ready. Certificates follow once it is |
| `--skip-checks` | install although the server is too small, or a port is taken |

## Look after it

| Command (with `sudo`) | What it does |
|---|---|
| `weirctl status` | what is running, and the age of the last backup |
| `weirctl logs [service] [-f]` | recent log lines of `web`, `api`, `engine`, `postgres`, `caddy`, `sandbox` or `embeddings` |
| `weirctl doctor` | looks for problems and says how to fix them |
| `weirctl backup [file]` | saves the database, by default in `/opt/weir/backups` |
| `weirctl backup --keys <file>` | saves the keys a backup needs on another server |
| `weirctl restore <file> [--keys <file>]` | replaces all data with a backup |
| `weirctl update` | backs up, moves to the latest version and goes back by itself if that fails |
| `weirctl restart` | starts everything and applies changes to `app.env` |
| `weirctl setup-link` | shows the first-account link again, until it has been used |
| `weirctl uninstall` | removes Weir and keeps your data in `/opt/weir` |
| `weirctl uninstall --delete-data` | removes Weir, its data, backups and keys, after you type the domain |

### Settings

Your settings are in `/opt/weir/app.env`: email, telemetry, integrations. Edit it, then run
`sudo weirctl restart`. All options are described in [`.env.example`](../../.env.example). Do not
edit `/opt/weir/.env`: it holds the generated passwords.

To change how the containers run, add a `docker-compose.override.yml` in `/opt/weir`; updates leave
it alone.

### Backups

`weirctl backup` writes one file. It is on the same server, so copy it somewhere else as well.
Automatic nightly backups are not built yet, and `weirctl` never deletes a backup. Until then, this
line in root's crontab makes one every night and removes those older than 14 days:

```
15 2 * * * /usr/local/bin/weirctl backup >/dev/null && find /opt/weir/backups -name 'weir-*.tar' -mtime +14 -delete
```

**Save your keys once, now, and keep them away from the server and from the backups:**

```sh
sudo weirctl backup --keys /root/weir-keys.env
```

A backup without the keys cannot read saved connections, and people with two-factor sign-in cannot
sign in. A backup never contains the keys, so one leaked file does not reveal your secrets.

To move to another server: install Weir there, copy both files over and run
`sudo weirctl restore <backup> --keys <keys file>`. If the domain changes, people must register
passkeys again, and SSO and webhook addresses need updating.

### Firewall

Docker opens ports 80 and 443 itself, past `ufw`. No other port is opened. If your provider has its
own firewall, allow 80/tcp, 443/tcp and 443/udp there.

## Memory

| Service | Limit |
|---|---|
| Postgres | 2 GB |
| Search model | 1.25 GB |
| Engine | 1 GB |
| Console | 768 MB |
| Sandbox for code steps | 768 MB |
| API | 512 MB |
| Caddy | 128 MB |
| **All together** | **6.4 GB** |

These are ceilings, not what Weir uses: a new install sits at about 1.5 GB.

The search model is the largest part at rest. See
[ADR 0005](../../docs/adr/0005-self-host-install.md) for what was measured, and on what.

## Build it yourself

The images and the bundle come from `.github/workflows/release.yml`. To publish your own changed
version for your own use, push the images to your registry and run
`infra/selfhost/build-bundle.sh vX.Y.Z <registry>/<path> <output dir>`: the bundle names the registry.
