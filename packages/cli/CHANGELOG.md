# Changelog

## Unreleased

- The licence is now MIT.

## 0.1.1

- `weir.config.ts` and flow files load in projects whose `package.json` says `"type": "commonjs"`, which `npm init -y` writes since npm 11. Before, they failed with "Cannot use import statement outside a module".

## 0.1.0

The first release of the `weir` command line.

- `weir login`: browser sign-in with OAuth 2.1, PKCE and a loopback redirect; sessions renew while used and end after 90 days. `--with-key` keeps an API key in a profile; `WEIR_API_KEY` always wins and is never stored.
- Credentials in the OS keychain through the optional `@napi-rs/keyring`, or in an AES-256-GCM file encrypted with a passphrase.
- Profiles: `weir profiles`, `weir switch`, `weir profiles rm`, `weir logout [--all]`, `weir whoami`.
- Operate: `weir events publish|get|list`, `weir runs list|get|wait|logs|cancel|retry`, `weir approvals list|get|decide`, `weir ledger list|verify`, `weir contracts list|call`, `weir tail`.
- Flows as code: `weir init`, `weir flows list|pull|validate|diff|push|publish`, `weir.config.ts` and `weir.lock.json` with canvas drift detection.
- Stable exit codes, `--json` on every command, and no colour or prompts when output is not a terminal or `CI` is set.
