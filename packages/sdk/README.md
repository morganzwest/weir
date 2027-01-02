# @weirlabs/sdk

TypeScript SDK for Weir. Define flows in code with the same versioned definition the canvas
builds, and call the HTTP API v1 from your services.

- ESM, typed, no runtime dependencies.
- Node 20 or later, Deno, Bun and edge runtimes (it uses `fetch` and Web Crypto).

```sh
npm install @weirlabs/sdk
```

## Call the API

Create an API key in **Developers > API keys** and keep it on your server.

```ts
import { WeirApiError, WeirClient } from "@weirlabs/sdk";

const weir = new WeirClient({
  apiKey: process.env.WEIR_API_KEY!,
  baseUrl: "https://api.your-domain.example",
});

// Publish an event. The idempotency key makes a retry safe: the same key is blocked as a duplicate.
const accepted = await weir.events.publish(
  {
    name: "guest.checkin.early_request",
    data: { reservationId: "AA-24811", requestedTime: "12:30", conversationId: "conv_1" },
  },
  { idempotencyKey: "AA-24811:early" },
);

// Follow the run it started.
const run = await weir.runs.get(accepted.runs[0]!.id);
console.log(run.status, run.steps.map((s) => `${s.name}: ${s.status}`));

// Every failed run, page by page.
for await (const failed of weir.runs.all({ status: "failed" })) {
  await weir.runs.retry(failed.id);
}

try {
  await weir.contracts.call("billing.refund.request", { reservationId: "AA-24811" });
} catch (error) {
  if (error instanceof WeirApiError) {
    // RFC 9457 problem details: status, code, detail, errors, checks, traceId.
    console.error(error.status, error.code, error.detail, error.problem.checks);
  }
}
```

| Area | Methods |
| --- | --- |
| Events | `events.publish(input, { idempotencyKey })`, `events.get(id)`, `events.list(query)`, `events.all(query)` |
| Runs | `runs.list(query)`, `runs.all(query)`, `runs.get(id)`, `runs.wait(id, options)`, `runs.cancel(id)`, `runs.retry(id)` |
| Approvals | `approvals.list(query)`, `approvals.all(query)`, `approvals.get(id)`, `approvals.decide(id, { decision, comment })` |
| Ledger | `ledger.list(query)`, `ledger.all({ after })`, `ledger.verify()` |
| Contracts | `contracts.call(name, data, { idempotencyKey })`, `contracts.list()` |
| Agents | `agents.list()` |
| Flows | `flows.list()`, `flows.get(id)`, `flows.versions(id)`, `flows.version(id, n)`, `flows.create(input)`, `flows.validate(draft)`, `flows.saveDraft(id, input)`, `flows.publish(id, input)`, `flows.push(flow, { publish })` |
| Live updates | `stream({ topics, lastEventId, signal })` |

## Follow what happens

`runs.wait()` returns a run once it has finished. It follows the live stream to notice changes at
once, and reads the run again every 15 seconds in case the stream is unavailable.

```ts
const accepted = await weir.events.publish({ name: "guest.checkin.early_request", data });
const run = await weir.runs.wait(accepted.runs[0]!.id, { timeoutMs: 5 * 60_000 });
console.log(run.status); // completed, failed, rejected or cancelled
```

`stream()` yields what happens in the workspace as IDs, so you fetch only what you need. It
reconnects on its own and resumes where it stopped.

```ts
const controller = new AbortController();
for await (const message of weir.stream({ topics: ["runs", "approvals"], signal: controller.signal })) {
  if (message.kind === "entry" && message.entry.type === "approval.requested") {
    const approval = await weir.approvals.get(message.entry.subject.id);
    console.log("Waiting for a decision:", approval.title);
  }
}
```


A `429` or `503` is retried (twice by default) after the `Retry-After` the API sends, or with
exponential backoff from 500 ms. Set `maxRetries`, `maxRetryDelayMs` and `timeoutMs` on the client.
Any other error status throws a `WeirApiError`.

## Define a flow in code

The flow function describes the steps: it runs once when you call `toDefinition()`, not for every
event, so steps are not awaited. A step's result is a reference: use it in a later step and it
becomes a template that the engine fills in when the flow runs.

```ts
import { contract, flow } from "@weirlabs/sdk";

export default flow({
  name: "Maintenance triage",
  trigger: contract("guest.issue.report", { contractId: "ctr_…" }),
  retries: 3,
  timeout: "60m",
  idempotencyKey: (event) => `${event.data.reservationId}:${event.data.category}`,
}, ({ event, step }) => {
  const severity = step.agent("Classify severity", {
    agentId: "ag_…",
    instruction: "Classify the fault as urgent, standard or cosmetic using the SLA.",
    decisions: ["urgent", "standard", "cosmetic"],
  });
  step.condition("Urgent?", { step: severity, field: "decision", op: "eq", value: "urgent" }, {
    true: () => {
      step.approval("Duty manager sign-off", { title: "Urgent fault", role: "approver", sla: "15m" }, {
        approved: () => {
          step.emit("Request contractor dispatch", {
            event: "maintenance.dispatch.requested",
            data: { unit: event.data.unit, severity: severity.decision },
          });
        },
      });
    },
    false: () => {
      step.message("Notify caretaker", {
        channel: "sms",
        to: "Caretaker rota",
        template: `New ${severity.decision} fault in ${event.data.unit}`,
      });
    },
  });
});
```

`toDefinition()` returns the definition the platform stores (`schemaVersion`, `trigger`,
`settings`, `nodes`, `edges`). To put a flow written in code into your workspace, push it. It is
saved as the draft of the flow with the same `id` or name (or a new flow), and published when you
pass a change note. Pushing needs an API key with `flows:write`, and publishing `flows:publish`.

```ts
import triage from "./flows/maintenance-triage";

const check = await weir.flows.validate(triage.toDefinition());
if (!check.ok) throw new Error(check.errors.map((e) => e.message).join("\n"));
const { flow, published } = await weir.flows.push(triage, { publish: { note: "From CI" } });
console.log(flow.id, published ? `v${published.version}` : "no changes to publish");
```

Steps are numbered `n2`, `n3`, … unless you give them an `id`; a
step given an `id` that already exists is the same step reached again, which is how two branches
meet. Steps after a condition or approval go inside its branches.

| Step | Method |
| --- | --- |
| Record | `step.record(name, { connector, op, object, key, fields, sampleResponse })` |
| HTTP | `step.http(name, { method, url, connectionId, headers, body, sampleResponse })` |
| Message | `step.message(name, { channel, to, template })` |
| Code | `step.run(name, { source, timeoutMs, connectionIds })` |
| Agent | `step.agent(name, { agentId, instruction, decisions, outputSchema })` |
| Knowledge | `step.retrieve(name, { sourceIds, query, topK })` |
| Delay | `step.sleep(name, "15m")` |
| Wait for event | `step.waitForEvent(name, { event, match, timeout })` |
| Emit | `step.emit(name, { event, topic, data })` |
| Connector tool | `step.mcp(name, { contract, args })` |
| Condition | `step.condition(name, { step, field, op, value }, { true, false })` |
| Approval | `step.approval(name, { title, role, sla }, { approved, rejected })` |

Triggers: `contract(name, { contractId })`, `event(name)`, `webhook(name)` and
`cron("0 7 * * *", { name: "schedule.daily_digest" })`, each with an optional `filter`.

The **Code** view of the flow builder shows any flow written this way; `generateSdkCode` from
`@weirlabs/sdk/codegen` produces it.

References are typed with an index signature. With `noUncheckedIndexedAccess` on, TypeScript
reports deep paths such as `event.data.guest.name` as possibly undefined; at run time they never
are. Write `event.data?.guest?.name` in such a project: optional chaining builds the same reference.

## Verify webhook signatures

Inbound webhooks are signed with `Weir-Signature: t=<unix seconds>,v1=<hex>` (HMAC-SHA256 of
`{t}.{raw body}` with the endpoint secret).

```ts
import { signWebhook, verifyWebhookSignature } from "@weirlabs/sdk";

const body = JSON.stringify({ reservationId: "AA-24811" });
const signature = await signWebhook(process.env.WEIR_WEBHOOK_SECRET!, body);
await fetch(endpointUrl, {
  method: "POST",
  headers: { "content-type": "application/json", "Weir-Signature": signature },
  body,
});

const verdict = await verifyWebhookSignature({ secret, header: signature, body });
// { ok: true, timestamp } or { ok: false, reason: "missing" | "malformed" | "expired" | "mismatch" }
```

## Releasing

From the repository root, signed in to npm (`npm login`) as an owner of the `weirlabs` organisation:

```sh
npm run package-push -- --dry-run   # checks, tests, builds and packs; publishes nothing
npm run package-push                # publishes to npm
```

Raise `version` in `package.json` and add a CHANGELOG section first. The script
refuses a version npm already has, and tags `sdk-v<version>` locally.

## Licence

MIT: see [LICENSE](./LICENSE). Versions up to 0.2.0 were published under a proprietary licence. See [CHANGELOG.md](./CHANGELOG.md).
