# @weirlabs/cli

The command line for [Weir](https://weir.morganwest.me), which you run on your own server: sign in through the browser, operate a workspace from the terminal, keep flows in your repository as TypeScript, and run checks in CI.

```bash
npm install --save-dev @weirlabs/cli
npx weir login --host https://api.your-domain.example
npx weir runs list --status failed --since 24h
```

Requires Node.js 22.18 or later. Full reference: <https://weir.morganwest.me/docs/cli>.

## Your server's address

There is no default server. The CLI takes the address of your server's API from the first of these:

1. `--host` on `weir login`
2. the saved profile, which remembers the address you signed in to
3. `WEIR_API_URL`
4. `host` in `weir.config.ts`

With `WEIR_API_KEY` set, no profile is used, so only the last two apply. If nothing names a server, the CLI asks for it in a terminal. Otherwise it stops with exit code 2, before it reads a key or sends anything.

## What it does

- **Sign in through the browser.** `weir login` uses OAuth with PKCE and a one-time listener on `127.0.0.1`. Sessions act as you, limited to your role and the scopes you allow, renew while used and end after 90 days at the latest. Tokens are kept in the OS keychain, or in a file encrypted with your passphrase. They are never written in plain text and never printed.
- **Operate a workspace.** `weir events`, `runs`, `approvals`, `ledger`, `contracts` and `tail` wrap the [`@weirlabs/sdk`](https://www.npmjs.com/package/@weirlabs/sdk) client. `--json` prints the API's own JSON.
- **Flows as code.** `weir init --pull`, then `weir flows validate`, `diff`, `push` and `publish`. The CLI refuses to overwrite a flow someone changed on the canvas.

## CI

Set `WEIR_API_KEY` and `WEIR_API_URL`; the CLI never prompts in CI.

```yaml
- run: npx weir flows validate
- run: npx weir flows push --publish --yes
  env:
    WEIR_API_KEY: ${{ secrets.WEIR_API_KEY }}
    WEIR_API_URL: https://api.your-domain.example
```

## Exit codes

0 success · 1 unexpected · 2 usage · 3 not signed in · 4 not allowed · 5 not found · 6 blocked or invalid · 7 differences found · 8 run did not succeed · 9 timed out · 10 Weir unavailable · 130 interrupted.

## Privacy

No telemetry. `--verbose` logs only method, route, status, duration and trace ID.

## Release

From the repository root, signed in to npm as an owner of the `weirlabs` organisation:

```sh
npm run package-push -- cli --dry-run   # checks, tests, builds and packs; publishes nothing
npm run package-push -- cli             # publishes to npm and tags cli-v<version>
```

Raise `version` in `package.json` and add a CHANGELOG section first. If the CLI needs a newer SDK,
publish the SDK first. The CLI is published to npm only.

## Licence

MIT: see `LICENSE`. Versions up to 0.1.1 were published under a proprietary licence.
