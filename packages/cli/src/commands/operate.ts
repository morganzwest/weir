// Commands that operate a workspace: events, runs, approvals, ledger, contracts and tail. Each is
// one SDK call or a few.

import {
  type Approval,
  type ApprovalStatus,
  type EventSummary,
  FINAL_RUN_STATUSES,
  isWeirApiError,
  type LedgerEntry,
  type PublishEventAccepted,
  type Run,
  type RunDetail,
  type RunStatus,
  type RunStep,
  type StreamTopic,
} from '@weirlabs/sdk';
import { bool, type CommandSpec, oneOf, str } from '../command';
import type { Context } from '../context';
import { formatDuration, relativeTime } from '../duration';
import { CliError, EXIT, usageError } from '../errors';
import { statusLabel } from '../output';
import { confirm } from '../prompt';
import { DATA_OPTIONS, LIST_OPTIONS, list, readData, waitForRuns } from './common';

const RUN_STATUSES: readonly RunStatus[] = [
  'queued',
  'running',
  'waiting',
  'completed',
  'failed',
  'rejected',
  'cancelled',
];

/** `guest.*` style patterns, matched client-side. */
function namePattern(pattern: string | undefined): ((name: string) => boolean) | null {
  if (!pattern) return null;
  const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  return (name) => re.test(name);
}

const colourStatus =
  (ctx: Context, statusColumns: readonly number[]) =>
  (column: number, raw: string, padded: string) =>
    statusColumns.includes(column) ? ctx.out.status(padded, raw) : padded;

// ---------------------------------------------------------------------------------------------
// Events

async function afterPublish(
  ctx: Context,
  accepted: PublishEventAccepted,
  values: Readonly<Record<string, unknown>>,
): Promise<number> {
  const { out } = ctx;
  const runIds = accepted.runs.map((r) => r.id);
  if (out.json && !values.wait) {
    out.printJson(accepted);
    return EXIT.ok;
  }
  if (!out.json) {
    if (out.quiet) out.line(accepted.event.id);
    else {
      const passed = accepted.checks.filter((c) => c.ok).length;
      out.line(
        `${out.paint('green', '✓')} Accepted  ${accepted.event.id}   ${passed} checks passed`,
      );
      out.line(
        runIds.length === 0
          ? '  Started no runs'
          : `  Started ${runIds.length} run${runIds.length === 1 ? '' : 's'}`,
      );
      for (const id of runIds) out.line(`  ${id}`);
    }
  }
  if (!values.wait || runIds.length === 0) return EXIT.ok;
  const { runs, exitCode } = await waitForRuns(ctx, runIds, values.timeout as string | undefined);
  if (out.json) out.printJson({ ...accepted, runs });
  else
    for (const run of runs) out.line(`  ${run.id}   ${run.flowName}   ${statusLabel(run.status)}`);
  return exitCode;
}

function blocked(error: unknown): never {
  if (isWeirApiError(error) && error.status === 422 && (error.problem.checks?.length ?? 0) > 0) {
    const failed = (error.problem.checks ?? []).filter((c) => !c.ok);
    throw new CliError(EXIT.invalid, `✕ Blocked by the gateway: ${error.detail ?? error.title}`, {
      details: failed.map((c) => `${c.k}: ${c.d ?? 'failed'}`),
      traceId: error.traceId,
    });
  }
  throw error;
}

const eventsPublish: CommandSpec = {
  path: ['events', 'publish'],
  group: 'Events',
  summary: 'Publish an event through the gateway.',
  usage:
    'weir events publish <name> [--data <json> | --data-file <path>] [--idempotency-key <key>] [--wait] [--timeout <dur>]',
  args: { min: 1, max: 1 },
  options: DATA_OPTIONS,
  async run(ctx, { values, positionals }) {
    const data = await readData(ctx, values);
    const { client } = await ctx.session();
    const key = str(values, 'idempotency-key');
    const accepted = await client.events
      .publish(
        { name: positionals[0] as string, data },
        key === undefined ? { signal: ctx.signal } : { idempotencyKey: key, signal: ctx.signal },
      )
      .catch((error: unknown) => blocked(error));
    return afterPublish(ctx, accepted, values);
  },
};

const eventsGet: CommandSpec = {
  path: ['events', 'get'],
  group: 'Events',
  summary: 'Show one event with its checks and the runs it started.',
  usage: 'weir events get <evt_id> [--json]',
  args: { min: 1, max: 1 },
  async run(ctx, { positionals }) {
    const { client } = await ctx.session();
    const result = await client.events.get(positionals[0] as string);
    const { out } = ctx;
    if (out.json) {
      out.printJson(result);
      return EXIT.ok;
    }
    const { event, runs } = result;
    out.line(
      `Event     ${event.name}   ${statusLabel(event.status)}   ${relativeTime(event.ts, ctx.now())}`,
    );
    out.line(`ID        ${event.id}`);
    out.line(`Source    ${event.source.kind} "${event.source.label}"`);
    if (event.reason) out.line(`Reason    ${event.reason}`);
    const failed = event.checks.filter((c) => !c.ok);
    out.line(
      `Checks    ${failed.length === 0 ? `${event.checks.map((c) => c.k).join(', ')}: all passed` : failed.map((c) => `${c.k} failed (${c.d ?? ''})`).join('; ')}`,
    );
    out.line(`Runs      ${runs.length === 0 ? 'none' : runs.map((r) => r.id).join(', ')}`);
    return EXIT.ok;
  },
};

const eventsList: CommandSpec = {
  path: ['events', 'list'],
  group: 'Events',
  summary: 'List recent events, newest first.',
  usage:
    'weir events list [--name <pattern>] [--status accepted|blocked] [--since <dur>] [--limit <n>] [--all]',
  args: { min: 0, max: 0 },
  options: {
    name: { type: 'string', value: '<pattern>', description: 'Event name, * allowed (guest.*)' },
    status: { type: 'string', value: '<status>', description: 'accepted or blocked' },
    test: { type: 'boolean', description: 'Test events instead of live ones' },
    ...LIST_OPTIONS,
  },
  async run(ctx, { values }) {
    const status = oneOf(values, 'status', ['accepted', 'blocked'] as const);
    const pattern = str(values, 'name');
    const exact = pattern && !pattern.includes('*') ? pattern : undefined;
    const match = namePattern(pattern);
    const { client } = await ctx.session();
    const listing = await list<EventSummary>(
      ctx,
      values,
      (q) =>
        client.events.list({
          ...q,
          ...(status ? { status } : {}),
          ...(exact ? { name: exact } : {}),
          ...(bool(values, 'test') ? { test: true } : {}),
        }),
      (e) => e.ts,
    );
    const items = match ? listing.items.filter((e) => match(e.name)) : listing.items;
    if (ctx.out.json) {
      ctx.out.printJson(
        match ? (Array.isArray(listing.json) ? items : { ...listing.json, items }) : listing.json,
      );
      return EXIT.ok;
    }
    if (ctx.out.quiet) {
      for (const e of items) ctx.out.line(e.id);
      return EXIT.ok;
    }
    const now = ctx.now();
    ctx.out.table(
      ['ID', 'NAME', 'STATUS', 'WHEN'],
      items.map((e) => [e.id, e.name, statusLabel(e.status), relativeTime(e.ts, now)]),
      colourStatus(ctx, [2]),
    );
    if (listing.more) ctx.out.info('More events: use --all or --limit.');
    return EXIT.ok;
  },
};

// ---------------------------------------------------------------------------------------------
// Runs

const FLOW_ID = /^flw_[0-7][0-9a-hjkmnp-tv-z]{25}$/;

const tookOf = (run: Run) =>
  run.startedAt && run.endedAt
    ? formatDuration(Date.parse(run.endedAt) - Date.parse(run.startedAt))
    : '–';

const runsList: CommandSpec = {
  path: ['runs', 'list'],
  group: 'Runs',
  summary: 'List runs, filtered by status, flow or time.',
  usage:
    'weir runs list [--status <s>] [--flow <name|flw_id>] [--since <dur>] [--limit <n>] [--all]',
  args: { min: 0, max: 0 },
  options: {
    status: { type: 'string', value: '<status>', description: RUN_STATUSES.join(', ') },
    flow: { type: 'string', value: '<name|flw_id>', description: 'Flow name or ID' },
    test: { type: 'boolean', description: 'Test runs instead of live ones' },
    ...LIST_OPTIONS,
  },
  async run(ctx, { values }) {
    const status = oneOf(values, 'status', RUN_STATUSES);
    const { client } = await ctx.session();
    let flowId = str(values, 'flow');
    if (flowId !== undefined && !FLOW_ID.test(flowId)) {
      const name = flowId;
      const { items } = await client.flows.list({ search: name });
      flowId = items.find((f) => f.name.toLowerCase() === name.toLowerCase())?.id;
      if (!flowId) throw new CliError(EXIT.notFound, `No flow is called "${name}".`);
    }
    const listing = await list<Run>(
      ctx,
      values,
      (q) =>
        client.runs.list({
          ...q,
          ...(status ? { status } : {}),
          ...(flowId ? { flowId } : {}),
          ...(bool(values, 'test') ? { test: true } : {}),
        }),
      (r) => r.createdAt,
    );
    if (ctx.out.json) {
      ctx.out.printJson(listing.json);
      return EXIT.ok;
    }
    if (ctx.out.quiet) {
      for (const r of listing.items) ctx.out.line(r.id);
      return EXIT.ok;
    }
    const now = ctx.now();
    ctx.out.table(
      ['ID', 'FLOW', 'STATUS', 'STARTED', 'TOOK'],
      listing.items.map((r) => [
        r.id,
        r.flowName,
        statusLabel(r.status),
        relativeTime(r.createdAt, now),
        tookOf(r),
      ]),
      colourStatus(ctx, [2]),
    );
    if (listing.more) ctx.out.info('More runs: use --all or --limit.');
    return EXIT.ok;
  },
};

function stepRow(step: RunStep): string[] {
  const took = step.endedAt
    ? formatDuration(Date.parse(step.endedAt) - Date.parse(step.startedAt))
    : '–';
  return [`${step.nodeId}  ${step.name}`, statusLabel(step.status), took, step.error ?? ''];
}

function printRun(ctx: Context, run: RunDetail): void {
  const { out } = ctx;
  out.line(
    `${run.flowName}${run.flowVersion ? ` v${run.flowVersion}` : ''}   ${statusLabel(run.status)}   started ${relativeTime(run.createdAt, ctx.now())}`,
  );
  out.line(`Run     ${run.id}`);
  out.line(`Event   ${run.eventId}  ${run.eventName}`);
  if (run.error) out.line(`Error   ${run.error}`);
  out.line();
  out.table(['STEP', 'STATUS', 'TOOK', 'NOTE'], run.steps.map(stepRow), colourStatus(ctx, [1]));
}

const runsGet: CommandSpec = {
  path: ['runs', 'get'],
  group: 'Runs',
  summary: 'Show a run and its steps.',
  usage: 'weir runs get <run_id> [--json]',
  args: { min: 1, max: 1 },
  async run(ctx, { positionals }) {
    const { client } = await ctx.session();
    const run = await client.runs.get(positionals[0] as string);
    if (ctx.out.json) ctx.out.printJson(run);
    else printRun(ctx, run);
    return EXIT.ok;
  },
};

const runsWait: CommandSpec = {
  path: ['runs', 'wait'],
  group: 'Runs',
  summary: 'Block until a run finishes. Exit 8 if it fails, 9 on timeout.',
  usage: 'weir runs wait <run_id> [--timeout <dur>] [--json]',
  args: { min: 1, max: 1 },
  options: {
    timeout: {
      type: 'string',
      value: '<dur>',
      description: 'Give up after this long (default 30m)',
    },
  },
  async run(ctx, { values, positionals }) {
    const id = positionals[0] as string;
    ctx.out.info(`◷ Waiting for ${id}…`);
    const { runs, exitCode } = await waitForRuns(ctx, [id], str(values, 'timeout'));
    const run = runs[0] as RunDetail;
    if (ctx.out.json) ctx.out.printJson(run);
    else
      ctx.out.line(
        `${statusLabel(run.status)}${run.startedAt && run.endedAt ? ` in ${tookOf(run)}` : ''}`,
      );
    return exitCode;
  },
};

const stepKey = (s: RunStep) => `${s.id}:${s.status}`;

const runsLogs: CommandSpec = {
  path: ['runs', 'logs'],
  group: 'Runs',
  summary: 'A run’s step timeline, followed live with --follow.',
  usage: 'weir runs logs <run_id> [--follow] [--json]',
  args: { min: 1, max: 1 },
  options: {
    follow: { type: 'boolean', short: 'f', description: 'Keep streaming until the run ends' },
  },
  async run(ctx, { values, positionals }) {
    const id = positionals[0] as string;
    const { client } = await ctx.session();
    const seen = new Set<string>();
    const print = (run: RunDetail) => {
      for (const step of run.steps) {
        if (seen.has(stepKey(step))) continue;
        seen.add(stepKey(step));
        if (ctx.out.json) ctx.out.ndjson(step);
        else {
          const at = (step.endedAt ?? step.startedAt).slice(11, 19);
          const status = statusLabel(step.status);
          ctx.out.line(
            `${at}  ${step.nodeId} ${step.name.padEnd(24)} ${ctx.out.status(status, status)}${step.error ? `   ${step.error}` : ''}`,
          );
        }
      }
    };
    let run = await client.runs.get(id);
    print(run);
    if (bool(values, 'follow') && !FINAL_RUN_STATUSES.includes(run.status)) {
      run = await client.runs.wait(id, {
        signal: ctx.signal,
        pollIntervalMs: 5_000,
        until: (latest) => {
          print(latest);
          return FINAL_RUN_STATUSES.includes(latest.status);
        },
      });
    }
    if (!ctx.out.json && FINAL_RUN_STATUSES.includes(run.status)) {
      const label = statusLabel(run.status);
      ctx.out.line(
        `${run.endedAt?.slice(11, 19) ?? ''}  Run ${ctx.out.status(label, label)}${run.startedAt && run.endedAt ? ` in ${tookOf(run)}` : ''}`,
      );
    }
    return EXIT.ok;
  },
};

const runsCancel: CommandSpec = {
  path: ['runs', 'cancel'],
  group: 'Runs',
  summary: 'Cancel a running or waiting run.',
  usage: 'weir runs cancel <run_id> [--yes]',
  args: { min: 1, max: 1 },
  async run(ctx, { positionals }) {
    const id = positionals[0] as string;
    const { client } = await ctx.session();
    const run = await client.runs.get(id);
    const ok = await confirm(
      ctx.terminal,
      `Cancel ${id} (${run.flowName})?\nIts remaining steps do not run and a waiting approval is withdrawn. This is recorded in the ledger.`,
      { yes: ctx.flags.yes },
    );
    if (!ok) {
      ctx.out.info('Not cancelled.');
      return EXIT.ok;
    }
    const result = await client.runs.cancel(id);
    if (ctx.out.json) ctx.out.printJson(result);
    else ctx.out.line(`${ctx.out.paint('green', '✓')} Cancelled ${result.runId}`);
    return EXIT.ok;
  },
};

const runsRetry: CommandSpec = {
  path: ['runs', 'retry'],
  group: 'Runs',
  summary: 'Retry a failed run from its failed step.',
  usage: 'weir runs retry <run_id> [--wait] [--timeout <dur>]',
  args: { min: 1, max: 1 },
  options: {
    wait: { type: 'boolean', description: 'Wait for the retried run to finish' },
    timeout: {
      type: 'string',
      value: '<dur>',
      description: 'With --wait, give up after this long',
    },
  },
  async run(ctx, { values, positionals }) {
    const { client } = await ctx.session();
    const result = await client.runs.retry(positionals[0] as string);
    if (!bool(values, 'wait')) {
      if (ctx.out.json) ctx.out.printJson(result);
      else
        ctx.out.line(`${ctx.out.paint('green', '✓')} Retrying ${result.runId} (${result.status})`);
      return EXIT.ok;
    }
    const { runs, exitCode } = await waitForRuns(ctx, [result.runId], str(values, 'timeout'));
    if (ctx.out.json) ctx.out.printJson(runs[0]);
    else ctx.out.line(`${result.runId}   ${statusLabel((runs[0] as RunDetail).status)}`);
    return exitCode;
  },
};

// ---------------------------------------------------------------------------------------------
// Approvals

const APPROVAL_STATUSES = ['waiting', 'approved', 'rejected', 'withdrawn'] as const;

const approvalsList: CommandSpec = {
  path: ['approvals', 'list'],
  group: 'Approvals',
  summary: 'Approvals, waiting ones first.',
  usage: 'weir approvals list [--status waiting|approved|rejected|withdrawn] [--limit <n>] [--all]',
  args: { min: 0, max: 0 },
  options: {
    status: { type: 'string', value: '<status>', description: 'Default: waiting' },
    ...LIST_OPTIONS,
  },
  async run(ctx, { values }) {
    const chosen = oneOf(values, 'status', APPROVAL_STATUSES) ?? 'waiting';
    const status: ApprovalStatus = chosen === 'waiting' ? 'pending' : chosen;
    const { client } = await ctx.session();
    const listing = await list<Approval>(
      ctx,
      values,
      (q) => client.approvals.list({ ...q, status }),
      (a) => a.createdAt,
    );
    if (ctx.out.json) {
      ctx.out.printJson(listing.json);
      return EXIT.ok;
    }
    const now = ctx.now();
    ctx.out.table(
      ['ID', 'TITLE', 'ROLE', 'STATUS', 'SLA'],
      listing.items.map((a) => [
        a.id,
        a.title,
        a.role,
        statusLabel(a.status),
        a.status !== 'pending'
          ? '–'
          : a.slaBreachedAt || Date.parse(a.slaDueAt) < now.getTime()
            ? `overdue ${relativeTime(a.slaDueAt, now).replace(' ago', '')}`
            : `${relativeTime(a.slaDueAt, now).replace('in ', '')} left`,
      ]),
      colourStatus(ctx, [3]),
    );
    if (listing.items.length === 0) ctx.out.info(`No ${chosen} approvals.`);
    return EXIT.ok;
  },
};

const approvalsGet: CommandSpec = {
  path: ['approvals', 'get'],
  group: 'Approvals',
  summary: 'One approval with its run and SLA.',
  usage: 'weir approvals get <apr_id> [--json]',
  args: { min: 1, max: 1 },
  async run(ctx, { positionals }) {
    const { client } = await ctx.session();
    const a = await client.approvals.get(positionals[0] as string);
    if (ctx.out.json) {
      ctx.out.printJson(a);
      return EXIT.ok;
    }
    const now = ctx.now();
    ctx.out.line(
      `${a.title}   ${statusLabel(a.status)}   SLA ${a.sla}, due ${relativeTime(a.slaDueAt, now)}`,
    );
    ctx.out.line(`ID      ${a.id}`);
    ctx.out.line(`Run     ${a.runId}   step ${a.stepName}`);
    ctx.out.line(`Asks    ${a.role}   risk ${a.risk}`);
    if (a.decidedAt) ctx.out.line(`Decided ${relativeTime(a.decidedAt, now)}`);
    return EXIT.ok;
  },
};

const approvalsDecide: CommandSpec = {
  path: ['approvals', 'decide'],
  group: 'Approvals',
  summary: 'Approve or reject, with a comment.',
  usage: 'weir approvals decide <apr_id> (--approve | --reject) [--comment <text>] [--yes]',
  args: { min: 1, max: 1 },
  options: {
    approve: { type: 'boolean', description: 'Approve' },
    reject: { type: 'boolean', description: 'Reject (a comment is required)' },
    comment: {
      type: 'string',
      value: '<text>',
      description: 'Stored with the decision and in the ledger',
    },
  },
  async run(ctx, { values, positionals }) {
    const approve = bool(values, 'approve');
    const reject = bool(values, 'reject');
    if (approve === reject) throw usageError('Pass exactly one of --approve or --reject.');
    const comment = str(values, 'comment');
    if (reject && !comment) throw usageError('Rejecting needs a reason: add --comment "…".');
    const id = positionals[0] as string;
    const { client } = await ctx.session();
    const a = await client.approvals.get(id);
    const ok = await confirm(
      ctx.terminal,
      `${approve ? 'Approve' : 'Reject'} "${a.title}" (${id})?\n${approve ? 'The run continues at once.' : 'The run stops at this step.'} The decision is recorded in the ledger.`,
      { yes: ctx.flags.yes },
    );
    if (!ok) {
      ctx.out.info('No decision made.');
      return EXIT.ok;
    }
    const decided = await client.approvals.decide(id, {
      decision: approve ? 'approved' : 'rejected',
      ...(comment ? { comment } : {}),
    });
    if (ctx.out.json) ctx.out.printJson(decided);
    else
      ctx.out.line(
        `${statusLabel(decided.status)}. Run ${decided.runId} ${approve ? 'continues' : 'stops'}.`,
      );
    return EXIT.ok;
  },
};

// ---------------------------------------------------------------------------------------------
// Ledger

const ledgerList: CommandSpec = {
  path: ['ledger', 'list'],
  group: 'Ledger',
  summary: 'Read the tamper-evident ledger.',
  usage:
    'weir ledger list [--type <type>] [--correlation <cor_id>] [--since <dur>] [--limit <n>] [--all]',
  args: { min: 0, max: 0 },
  options: {
    type: {
      type: 'string',
      value: '<type>',
      description: 'For example run.completed or cli_session.*',
    },
    correlation: { type: 'string', value: '<cor_id>', description: 'One chain of events' },
    ...LIST_OPTIONS,
  },
  async run(ctx, { values }) {
    const type = str(values, 'type');
    const match = type?.includes('*') ? namePattern(type) : null;
    const correlation = str(values, 'correlation');
    const { client } = await ctx.session();
    const listing = await list<LedgerEntry>(
      ctx,
      values,
      (q) =>
        client.ledger.list({
          ...q,
          ...(type && !match ? { type } : {}),
          ...(correlation ? { correlationId: correlation } : {}),
        }),
      (e) => e.ts,
    );
    const items = match ? listing.items.filter((e) => match(e.type)) : listing.items;
    if (ctx.out.json) {
      ctx.out.printJson(match ? items : listing.json);
      return EXIT.ok;
    }
    ctx.out.table(
      ['SEQ', 'WHEN', 'TYPE', 'ACTOR', 'SUMMARY'],
      items.map((e) => [
        String(e.seq),
        e.ts.slice(0, 16).replace('T', ' '),
        e.type,
        e.actor.label,
        e.summary,
      ]),
    );
    return EXIT.ok;
  },
};

const ledgerVerify: CommandSpec = {
  path: ['ledger', 'verify'],
  group: 'Ledger',
  summary: 'Check the hash chain end to end. Exit 6 if a link is broken.',
  usage: 'weir ledger verify [--json]',
  args: { min: 0, max: 0 },
  async run(ctx) {
    const { client } = await ctx.session();
    const started = performance.now();
    const result = await client.ledger.verify();
    if (ctx.out.json) ctx.out.printJson(result);
    else if (result.ok) {
      ctx.out.line(
        `${ctx.out.paint('green', '✓')} Chain verified: ${result.count.toLocaleString('en-GB')} entries, head ${result.head?.slice(0, 12) ?? '–'}…, checked in ${formatDuration(performance.now() - started)}`,
      );
    } else {
      ctx.out.line(
        `${ctx.out.paint('red', '✕')} Chain broken: ${result.failures} failing link${result.failures === 1 ? '' : 's'} in ${result.count} entries`,
      );
    }
    return result.ok ? EXIT.ok : EXIT.invalid;
  },
};

// ---------------------------------------------------------------------------------------------
// Contracts

const contractsList: CommandSpec = {
  path: ['contracts', 'list'],
  group: 'Contracts',
  summary: 'Contracts in the workspace, with their versions.',
  usage: 'weir contracts list [--json]',
  args: { min: 0, max: 0 },
  async run(ctx) {
    const { client } = await ctx.session();
    const result = await client.contracts.list();
    if (ctx.out.json) {
      ctx.out.printJson(result);
      return EXIT.ok;
    }
    ctx.out.table(
      ['NAME', 'VERSION', 'RISK', 'STATUS', 'TITLE'],
      result.items.map((c) => [c.name, String(c.version), c.risk, statusLabel(c.status), c.title]),
      colourStatus(ctx, [3]),
    );
    return EXIT.ok;
  },
};

const contractsCall: CommandSpec = {
  path: ['contracts', 'call'],
  group: 'Contracts',
  summary: 'Call a contract the way an agent would, through the gateway.',
  usage:
    'weir contracts call <name> [--data <json> | --data-file <path>] [--idempotency-key <key>] [--wait]',
  args: { min: 1, max: 1 },
  options: DATA_OPTIONS,
  async run(ctx, { values, positionals }) {
    const data = await readData(ctx, values);
    const { client } = await ctx.session();
    const key = str(values, 'idempotency-key');
    const accepted = await client.contracts
      .call(
        positionals[0] as string,
        data,
        key === undefined ? { signal: ctx.signal } : { idempotencyKey: key, signal: ctx.signal },
      )
      .catch((error: unknown) => blocked(error));
    return afterPublish(ctx, accepted, values);
  },
};

// ---------------------------------------------------------------------------------------------
// Tail

const TOPICS: readonly StreamTopic[] = ['events', 'runs', 'approvals', 'ledger'];

const tail: CommandSpec = {
  path: ['tail'],
  group: 'Live',
  summary: 'Stream the workspace’s events, runs and approvals as they happen.',
  usage: 'weir tail [--topics events,runs,approvals] [--name <pattern>] [--json]',
  args: { min: 0, max: 0 },
  options: {
    topics: {
      type: 'string',
      value: '<list>',
      description: 'Comma-separated: events, runs, approvals, ledger',
    },
    name: { type: 'string', value: '<pattern>', description: 'Only events whose name matches' },
  },
  async run(ctx, { values }) {
    const raw = str(values, 'topics');
    const topics = raw
      ? raw
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : ['events', 'runs', 'approvals'];
    const unknown = topics.filter((t) => !(TOPICS as readonly string[]).includes(t));
    if (unknown.length > 0)
      throw usageError(`Unknown topic ${unknown.join(', ')}. Topics: ${TOPICS.join(', ')}.`);
    const match = namePattern(str(values, 'name'));
    const session = await ctx.session();
    const me = await session.me().catch(() => null);
    ctx.out.info(
      `Streaming ${me ? `${me.organisation.name} / ${me.workspace.name}` : 'the workspace'}. Press Ctrl+C to stop.`,
    );
    const names = new Map<string, string>();
    for await (const message of session.client.stream({
      topics: topics as StreamTopic[],
      signal: ctx.signal,
    })) {
      if (message.kind === 'reset') {
        ctx.out.info('Missed too much to replay; continuing from now.');
        continue;
      }
      if (message.kind !== 'entry') continue;
      const { entry, topic } = message;
      let label = entry.subject.id;
      if (topic === 'events' && entry.subject.kind === 'event') {
        let name = names.get(entry.subject.id);
        if (name === undefined) {
          name = await session.client.events
            .get(entry.subject.id)
            .then((r) => r.event.name)
            .catch(() => '');
          names.set(entry.subject.id, name);
        }
        if (match && !match(name)) continue;
        label = `${name}  ${entry.subject.id}`;
      } else if (match) continue;
      if (ctx.out.json) ctx.out.ndjson(message);
      else
        ctx.out.line(
          `${entry.ts.slice(11, 19)}  ${topic.padEnd(9)} ${entry.type.padEnd(24)} ${label}`,
        );
    }
    return EXIT.ok;
  },
};

export const operateCommands: CommandSpec[] = [
  eventsPublish,
  eventsGet,
  eventsList,
  runsList,
  runsGet,
  runsWait,
  runsLogs,
  runsCancel,
  runsRetry,
  approvalsList,
  approvalsGet,
  approvalsDecide,
  ledgerList,
  ledgerVerify,
  contractsList,
  contractsCall,
  tail,
];
