# Run Weir on your own server

Everything runs on one Linux server with Docker. All features are free; there are no licence keys.

> **Early preview.** Weir is new. [Copy backups off the server](#backups), and try it before you depend on it.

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
| `weirctl status` | what is running, the age of the last backups, and whether they worked |
| `weirctl logs [service] [-f]` | recent log lines of `web`, `api`, `engine`, `postgres`, `caddy`, `sandbox` or `embeddings` |
| `weirctl doctor` | looks for problems and says how to fix them |
| `weirctl backup [file]` | saves the database, by default in `/opt/weir/backups` |
| `weirctl backup --keys <file>` | saves the keys a backup needs on another server |
| `weirctl backup connect` | also copies backups, encrypted, to storage of your own |
| `weirctl backup list` | shows the copies in that storage |
| `weirctl backup disconnect` | stops copying. What is stored stays there |
| `weirctl restore <file> [--keys <file>]` | replaces all data with a backup. `--unfinished cancel\|continue` decides about [unfinished work](#unfinished-work-in-a-backup) |
| `weirctl restore --remote [<id>] [--keys <file>]` | the same, with a copy from your storage |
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

### Updates

`sudo weirctl update` downloads the new version while Weir still runs. Then Weir goes offline for a few
minutes while it is backed up and updated. Press Ctrl+C during the download to stop it; nothing has changed
then. After that, a closed connection or Ctrl+C does not stop the update. Follow it with
`sudo tail -f /opt/weir/update.log`.

If the server restarts or loses power during an update, Weir can stay offline. Run `sudo weirctl restart`.
`update`, `doctor`, `backup`, `restore` and the nightly backup do the same first:

| The update had got to | What happens |
|---|---|
| the download | nothing; the old version is still there |
| the backup | Weir goes back to the old version. Its data has not changed |
| the changes to the database | the update is completed. If that fails, Weir goes back and restores the backup |
| starting the new version | the update is completed. The backup is never restored by itself, because people may have used the new version already |

### Backups

Weir backs itself up every night at 02:15 UTC to `/opt/weir/backups` and keeps the newest 7 of those
nightly backups. Backups you make yourself, or that an update or a restore makes, are never removed. To
turn the nightly ones off: `sudo systemctl disable --now weir-backup.timer`, then `sudo weirctl doctor`,
which also tells Weir not to warn about it. Up to a day of work can be lost.

If you used the crontab line from an earlier version of this guide, remove it.

**These backups are on the server they protect.** To survive losing it, connect storage of your own:

```sh
sudo weirctl backup connect
```

It asks where to copy to, proves that it can write, read back and delete there, and makes the first
copy. The nightly backups are then copied as well, and so is each one you make with `sudo weirctl backup`;
the last 35 days are kept. Copies are encrypted on your server by [restic](https://restic.net) before they
leave it. Nothing goes through us.

| Storage | You need |
|---|---|
| S3-compatible: any provider, or your own such as [Garage](https://garagehq.deuxfleurs.fr) | the address, an existing bucket, and an access key that may read, write and delete in it |
| Another server, over SFTP | its name and a user. Weir shows a public key to add there, and its fingerprint to check |

Use a private bucket for this alone. Whoever takes over your server can delete what it can delete, so
turn on versioning or a recovery period in the storage if it has one.

**Save your keys, and keep them away from the server and from the storage.** Do it again after connecting
storage, and replace the older file:

```sh
sudo weirctl backup --keys /root/weir-keys.env
```

- Without this file, the copies in your storage cannot be opened if the server is lost. Nobody can
  recover them for you.
- A backup restored without it cannot read saved connections, and people with two-factor sign-in cannot
  sign in.
- A backup never contains the keys, and the keys file does not contain the access key of your storage, so
  one leaked file does not reveal your secrets.

`weirctl status` and `weirctl doctor` warn when a backup failed or is more than 26 hours old. Owners and
Admins also see it in Weir, on every page and under Settings, General. If you set up email, they get one
message when backups stop and one when they work again. A server that is down cannot warn anyone; for that,
have a monitor somewhere else watch `https://app.<your domain>/health`.

#### Restore on another server

Install Weir there, then use the storage and the keys file:

```sh
sudo weirctl restore --remote --keys weir-keys.env
```

It asks for an access key of the storage, shows the backups and restores the one you choose. Without
storage, copy a backup file over and run `sudo weirctl restore <backup> --keys <keys file>`.

- Work that was unfinished in the backup does not run again by itself; see below.
- Your settings in `app.env`, such as email, are not in a backup. The restore lists the ones to add again.
- Run `weirctl backup connect` on the new server once the old one has stopped.
- If the domain changes, people must register passkeys again, and SSO and webhook addresses need updating.
- Personal data that was redacted after the backup was made is back. Redact it again.

#### Unfinished work in a backup

A backup can catch flow runs, agent turns, approvals and messages half way. Some of that may have been
finished after the backup was made, so running it again could send a message or a request twice. Every
restore, on this server or another, therefore says how much was unfinished and asks what to do:

| Answer | What happens |
|---|---|
| `cancel`, or just Enter | the runs end as cancelled with "Cancelled after a restore", their approvals are withdrawn, the agents do not answer, and messages and alerts that were still waiting are not sent. The ledger has an entry for each run, approval and agent turn. Flows with a schedule start at their next time |
| `continue` | the work goes on where it was in the backup, and anything that is overdue runs at once. A flow with a schedule runs once for the latest time since the backup, even if it ran then |

Weir stays offline until you answer. With `--yes`, or without a terminal, the work is cancelled. To choose
without a question, add `--unfinished cancel` or `--unfinished continue`. If nothing was unfinished, there is
no question, and flows with a schedule start at their next time.

To run a cancelled flow again after all, open the run and choose Replay.

Regular jobs, such as retention and reading HubSpot, go on as normal. So do agent tests and shadow runs,
which use your model provider but change nothing outside Weir. Messages that arrived in HubSpot after the
backup was made are new to the restored Weir, so agents and flows may answer them again. To prevent that,
pause those agents and flows before you make a backup that you plan to restore.

#### Connect without questions

| Setting | Meaning |
|---|---|
| `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET` | the address, such as `https://s3.example.com`, and the bucket |
| `BACKUP_S3_ACCESS_KEY`, `BACKUP_S3_SECRET_KEY` | the access key |
| `BACKUP_S3_FOLDER`, `BACKUP_S3_REGION` | optional: a folder (`weir`) and a region |
| `BACKUP_SFTP_HOST`, `BACKUP_SFTP_USER` | the other server and the user there |
| `BACKUP_SFTP_FINGERPRINT` | the fingerprint you expect, such as `SHA256:...` |
| `BACKUP_SFTP_PORT`, `BACKUP_SFTP_FOLDER` | optional: a port (`22`) and a folder (`weir-backups`) |

Set them in the environment of `weirctl backup connect --yes` or `weirctl restore --remote --yes`. Over
SFTP, the first attempt prints the public key to add and then fails; run it again once the key is there.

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

These are ceilings, not what Weir uses: a new install sits at about 1.5 GB. Copying a backup to your
storage takes up to 512 MB more while it runs.

The search model is the largest part at rest. See
[ADR 0005](../../docs/adr/0005-self-host-install.md) for what was measured, and on what.

## Build it yourself

The images and the bundle come from `.github/workflows/release.yml`. To publish your own changed
version for your own use, push the images to your registry and run
`infra/selfhost/build-bundle.sh vX.Y.Z <registry>/<path> <output dir>`: the bundle names the registry.
