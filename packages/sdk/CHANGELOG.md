# Changelog

All notable changes to `@weirlabs/sdk`. The package follows [semantic versioning](https://semver.org);
before 1.0, a minor version may change the API.

## Unreleased

### Changed

- The licence is now MIT.
- The examples use `https://api.your-domain.example` in place of your own server's API address.

## 0.2.0

### Added

- `events.list()` and `events.all()`: events newest first, without their data.
- `approvals.get(id)` and `approvals.all()`; `ledger.all({ after })` resumes an export after a
  cursor.
- `stream()`: live updates from `GET /v1/stream` as typed messages. It reconnects with backoff,
  resumes with `Last-Event-ID`, and treats a stream silent for 45 seconds as dead.
- `runs.wait(id)`: waits until a run finishes (or `until` holds), following the stream and
  polling as a fallback, with `timeoutMs` and `signal`.
- `contracts.list()` and `agents.list()`.
- `flows.list()`, `get()`, `versions()`, `version()`, `create()`, `validate()`, `saveDraft()`,
  `publish()` and `push()`, which saves a flow written with `flow(...)` as the draft of the flow
  with its ID or name, or creates it, and can publish it. These need the new API key scopes
  `flows:read`, `flows:write` and `flows:publish`.
- `FINAL_RUN_STATUSES` and types for every new response.

### Changed

- The package is now `@weirlabs/sdk` (it was `@weir/sdk`), published publicly on npm
  under a proprietary licence (see LICENSE). Change your imports and dependency name.
- Flows in code are no longer read-only: `flows.push()` saves and publishes them.
- Every public method declares its return type.

## 0.1.0

- First version: the HTTP API v1 client, webhook signatures, flows in code and code generation.
