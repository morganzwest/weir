// Flows as code (D-348): weir.config.ts names the workspace, weir/flows holds one flow per file,
// weir/weir.lock.json ties files to flows. Push writes drafts; publishing is separate.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  type FlowDetail,
  type FlowIssue,
  type FlowSummary,
  isWeirApiError,
  type WeirClient,
} from '@weirlabs/sdk';
import { type CodegenInput, generateSdkCode } from '@weirlabs/sdk/codegen';
import { bool, type CommandSpec, oneOf, str } from '../command';
import { DEFAULT_HOST } from '../config/profiles';
import { DEFAULT_FLOWS_DIR, type Project, projectFrom } from '../config/project';
import type { Context, Session } from '../context';
import { CliError, EXIT, usageError } from '../errors';
import { CHANGE_MARK, type Change, diffDefinitions } from '../flows/diff';
import { definitionHash } from '../flows/hash';
import { fileNameFor, type LoadProblem, type LocalFlow, loadFlows } from '../flows/load';
import { fileForFlow, type LockFile, readLock, writeLock } from '../flows/lock-file';
import { statusLabel } from '../output';
import { confirm } from '../prompt';
import { versions } from '../version';

interface Workspace {
  project: Project;
  session: Session;
  client: WeirClient;
  lock: LockFile;
}

async function openWorkspace(ctx: Context): Promise<Workspace> {
  const project = await ctx.project();
  if (!project) {
    throw new CliError(
      EXIT.usage,
      'No weir.config.ts here or above. Run weir init to set up flows as code.',
    );
  }
  const session = await ctx.session();
  await ctx.assertProjectWorkspace(project, session);
  return {
    project,
    session,
    client: session.client,
    lock: readLock(project.lockPath, project.config.workspace),
  };
}

const slash = (path: string) => path.replace(/\\/g, '/');

const display = (ws: Workspace, file: string) =>
  slash(relative(ws.project.root, join(ws.project.flowsDir, file)));

function printProblems(ctx: Context, problems: readonly LoadProblem[]): void {
  for (const p of problems)
    ctx.out.error(`${ctx.out.paintErr('red', '✕')} ${p.file}: ${p.message}`);
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ---------------------------------------------------------------------------------------------
// Plans: what push would do for each file

type PlanStatus = 'new' | 'unchanged' | 'changed';

export interface Plan {
  local: LocalFlow;
  remote: FlowDetail | null;
  status: PlanStatus;
  /** The canvas moved on since the lock file and differs from the repository. */
  drift: string | null;
  changes: Change[];
}

/**
 * Compares one local flow with its remote draft. Drift: the remote draft differs from both what
 * the lock file last recorded and the repository, so someone edited it on the canvas.
 */
export function planFor(
  local: LocalFlow,
  remote: FlowDetail | null,
  lockedHash: string | undefined,
): Plan {
  if (!remote) return { local, remote: null, status: 'new', drift: null, changes: [] };
  const remoteHash = definitionHash(remote.draft);
  const renamed = remote.name !== local.flow.name;
  const redescribed =
    local.flow.description !== undefined && local.flow.description !== remote.description;
  const status: PlanStatus =
    remoteHash === local.hash && !renamed && !redescribed ? 'unchanged' : 'changed';
  let drift: string | null = null;
  if (remoteHash !== local.hash && remoteHash !== lockedHash) {
    drift = lockedHash
      ? `${remote.name} changed on the canvas since it was last pulled or pushed.`
      : `${remote.name} already exists in the workspace and is not in weir.lock.json.`;
  }
  const changes = diffDefinitions(remote.draft, local.definition);
  if (redescribed) changes.unshift({ kind: 'changed', target: 'description', detail: 'changed' });
  if (renamed) {
    changes.unshift({
      kind: 'changed',
      target: 'name',
      detail: `"${remote.name}" → "${local.flow.name}"`,
    });
  }
  return { local, remote, status, drift, changes };
}

async function plan(ws: Workspace, flows: readonly LocalFlow[]): Promise<Plan[]> {
  const remoteList = await ws.client.flows.list({ status: 'all' });
  const byName = new Map(remoteList.items.map((f) => [f.name, f]));
  const plans: Plan[] = [];
  for (const local of flows) {
    const entry = ws.lock.flows[local.file];
    const id = entry?.flowId ?? local.flow.id ?? byName.get(local.flow.name)?.id;
    let remote: FlowDetail | null = null;
    if (id) {
      remote = await ws.client.flows.get(id).catch((error: unknown) => {
        if (isWeirApiError(error) && error.status === 404) return null;
        throw error;
      });
    }
    plans.push(planFor(local, remote, entry?.hash));
  }
  return plans;
}

function printPlans(
  ctx: Context,
  ws: Workspace,
  plans: readonly Plan[],
  format: 'text' | 'markdown',
): void {
  const { out } = ctx;
  const md = format === 'markdown';
  if (md) out.line('## Weir flows\n');
  for (const p of plans) {
    const where = display(ws, p.local.file);
    const from = p.remote?.currentVersion ? `v${p.remote.currentVersion}` : 'draft';
    const head =
      p.status === 'new' ? 'new flow' : p.status === 'unchanged' ? 'no changes' : `${from} → draft`;
    out.line(
      md
        ? `**${p.local.flow.name}** \`${where}\` ${head}`
        : `${out.paint('blue', p.local.flow.name)}  ${where}  ${head}`,
    );
    if (p.drift)
      out.line(md ? `- Warning: ${p.drift}` : `  ${out.paint('yellow', '!')} ${p.drift}`);
    for (const c of p.changes) {
      const mark = CHANGE_MARK[c.kind];
      const colour = c.kind === 'added' ? 'green' : c.kind === 'removed' ? 'red' : 'yellow';
      out.line(
        md
          ? `- \`${mark}\` ${c.target}: ${c.detail}`
          : `  ${out.paint(colour, mark)} ${c.target}   ${c.detail}`,
      );
    }
    if (md) out.line();
  }
  const pending = plans.filter((p) => p.status !== 'unchanged');
  const created = pending.filter((p) => p.status === 'new').length;
  out.line(
    pending.length === 0
      ? 'Nothing to push: the workspace matches the repository.'
      : `${plural(pending.length, 'flow')} to push (${pending.length - created} changed, ${created} new).`,
  );
}

const plansJson = (ws: Workspace, plans: readonly Plan[]) =>
  plans.map((p) => ({
    file: display(ws, p.local.file),
    name: p.local.flow.name,
    flowId: p.remote?.id ?? null,
    status: p.status,
    drift: p.drift,
    changes: p.changes,
  }));

// ---------------------------------------------------------------------------------------------
// Validation

interface Validated {
  file: string;
  errors: FlowIssue[];
  warnings: FlowIssue[];
}

async function serverValidate(
  ws: Workspace,
  flows: readonly LocalFlow[],
  ids: ReadonlyMap<string, string>,
): Promise<Validated[]> {
  const results: Validated[] = [];
  for (const local of flows) {
    const flowId = ids.get(local.file);
    const result = await ws.client.flows.validate(local.definition, flowId ? { flowId } : {});
    results.push({ file: local.file, errors: result.errors, warnings: result.warnings });
  }
  return results;
}

const issueLine = (issue: FlowIssue) =>
  `${issue.nodeId ? `${issue.nodeId}: ` : ''}${issue.message}`;

const FILES = { min: 0, max: 100 } as const;

const flowsValidate: CommandSpec = {
  path: ['flows', 'validate'],
  group: 'Flows',
  summary: 'Check every flow locally, then on the server, without saving.',
  usage: 'weir flows validate [<file>…] [--local]',
  args: FILES,
  options: {
    local: { type: 'boolean', description: 'Skip the server check (no credential needed)' },
  },
  async run(ctx, { values, positionals }) {
    const project = await ctx.project();
    if (!project) {
      throw new CliError(EXIT.usage, 'No weir.config.ts here or above. Run weir init.');
    }
    const { flows, problems } = await loadFlows(project.flowsDir, positionals, ctx.cwd);
    printProblems(ctx, problems);
    let results: Validated[];
    if (bool(values, 'local')) {
      results = flows.map((f) => ({ file: f.file, errors: [], warnings: [] }));
    } else {
      const ws = await openWorkspace(ctx);
      const ids = new Map(
        flows.flatMap((f) => {
          const id = ws.lock.flows[f.file]?.flowId ?? f.flow.id;
          return id ? [[f.file, id] as const] : [];
        }),
      );
      results = await serverValidate(ws, flows, ids);
    }
    const invalid = problems.length + results.filter((r) => r.errors.length > 0).length;
    if (ctx.out.json) {
      ctx.out.printJson({
        results: results.map((r) => ({ ...r, ok: r.errors.length === 0 })),
        problems,
      });
    } else {
      for (const r of results) {
        const ok = r.errors.length === 0;
        ctx.out.line(`${ok ? ctx.out.paint('green', '✓') : ctx.out.paint('red', '✕')} ${r.file}`);
        for (const e of r.errors) ctx.out.line(`    ${issueLine(e)}`);
        for (const w of r.warnings) {
          ctx.out.line(`    ${ctx.out.paint('yellow', 'warning')} ${issueLine(w)}`);
        }
      }
      if (invalid > 0) {
        ctx.out.line(`${invalid} of ${results.length + problems.length} flows invalid`);
      }
    }
    return invalid > 0 ? EXIT.invalid : EXIT.ok;
  },
};

// ---------------------------------------------------------------------------------------------
// Diff and push

const flowsDiff: CommandSpec = {
  path: ['flows', 'diff'],
  group: 'Flows',
  summary: 'What push would change, step by step.',
  usage: 'weir flows diff [<file>…] [--format text|markdown|json] [--exit-code]',
  args: FILES,
  options: {
    format: {
      type: 'string',
      value: '<format>',
      description: 'text, markdown (for a CI job summary) or json',
    },
    'exit-code': { type: 'boolean', description: 'Exit 7 when there are differences' },
  },
  async run(ctx, { values, positionals }) {
    const format =
      oneOf(values, 'format', ['text', 'markdown', 'json'] as const) ??
      (ctx.out.json ? 'json' : 'text');
    const ws = await openWorkspace(ctx);
    const { flows, problems } = await loadFlows(ws.project.flowsDir, positionals, ctx.cwd);
    if (problems.length > 0) {
      printProblems(ctx, problems);
      return EXIT.invalid;
    }
    const plans = await plan(ws, flows);
    if (format === 'json') ctx.out.printJson(plansJson(ws, plans));
    else printPlans(ctx, ws, plans, format);
    const different = plans.some((p) => p.status !== 'unchanged');
    return bool(values, 'exit-code') && different ? EXIT.differences : EXIT.ok;
  },
};

const DEFAULT_NOTE = 'Published from the Weir CLI';

function checkNote(note: string): string {
  if (note.length > 500) throw usageError('--note takes at most 500 characters.');
  return note;
}

interface Pushed {
  file: string;
  flow: FlowDetail;
  created: boolean;
  published: number | null;
}

async function writeDrafts(ctx: Context, ws: Workspace, plans: readonly Plan[]): Promise<Pushed[]> {
  const tick = ctx.out.paintErr('green', '✓');
  const results: Pushed[] = [];
  for (const p of plans) {
    const description =
      p.local.flow.description === undefined ? {} : { description: p.local.flow.description };
    if (p.status === 'new' || !p.remote) {
      const flow = await ws.client.flows.create({
        name: p.local.flow.name,
        ...description,
        draft: p.local.definition,
      });
      ctx.out.info(`  ${tick} ${p.local.flow.name}   new flow, draft created`);
      results.push({ file: p.local.file, flow, created: true, published: null });
      continue;
    }
    if (p.status === 'unchanged') {
      results.push({ file: p.local.file, flow: p.remote, created: false, published: null });
      continue;
    }
    try {
      const flow = await ws.client.flows.saveDraft(p.remote.id, {
        expectedRevision: p.remote.draftRevision,
        draft: p.local.definition,
        name: p.local.flow.name,
        ...description,
      });
      ctx.out.info(`  ${tick} ${p.local.flow.name}   draft saved`);
      results.push({ file: p.local.file, flow, created: false, published: null });
    } catch (error) {
      if (isWeirApiError(error) && error.status === 409) {
        throw new CliError(
          EXIT.differences,
          `${p.remote.name} changed on the canvas while pushing. Run weir flows pull, merge, then push again.`,
        );
      }
      throw error;
    }
  }
  return results;
}

async function publishPushed(
  ctx: Context,
  ws: Workspace,
  results: Pushed[],
  note: string,
): Promise<void> {
  const toPublish = results.filter((r) => r.flow.hasUnpublishedChanges);
  if (toPublish.length === 0) return;
  const ok = await confirm(
    ctx.terminal,
    `Publish ${plural(toPublish.length, 'flow')} (${toPublish.map((r) => r.flow.name).join(', ')})?\nNew runs use them at once; runs in progress keep their version. This is recorded in the ledger.`,
    { yes: ctx.flags.yes },
  );
  if (!ok) {
    ctx.out.info('Drafts saved; nothing published.');
    return;
  }
  for (const r of toPublish) {
    const published = await ws.client.flows.publish(r.flow.id, {
      expectedRevision: r.flow.draftRevision,
      note,
    });
    r.flow = published.flow;
    r.published = published.version.version;
    ctx.out.info(
      `  ${ctx.out.paintErr('green', '✓')} ${r.flow.name}   v${published.version.version} active`,
    );
  }
}

const flowsPush: CommandSpec = {
  path: ['flows', 'push'],
  group: 'Flows',
  summary: 'Create draft versions from the repository; optionally publish them.',
  usage: 'weir flows push [<file>…] [--check] [--publish] [--note <text>] [--force] [--yes]',
  args: FILES,
  options: {
    check: {
      type: 'boolean',
      description: 'Validate and diff only; exit 7 if anything would change',
    },
    publish: { type: 'boolean', description: 'Publish the drafts too (needs flows:publish)' },
    note: {
      type: 'string',
      value: '<text>',
      description: `Change note when publishing (default "${DEFAULT_NOTE}")`,
    },
    force: { type: 'boolean', description: 'Overwrite canvas edits newer than the lock file' },
  },
  async run(ctx, { values, positionals }) {
    const note = checkNote(str(values, 'note') ?? DEFAULT_NOTE);
    const ws = await openWorkspace(ctx);
    const { flows, problems } = await loadFlows(ws.project.flowsDir, positionals, ctx.cwd);
    if (problems.length > 0) {
      printProblems(ctx, problems);
      return EXIT.invalid;
    }
    const plans = await plan(ws, flows);

    const ids = new Map(
      plans.flatMap((p) => (p.remote ? [[p.local.file, p.remote.id] as const] : [])),
    );
    const invalid = (await serverValidate(ws, flows, ids)).filter((v) => v.errors.length > 0);
    if (invalid.length > 0) {
      for (const v of invalid) {
        ctx.out.error(`${ctx.out.paintErr('red', '✕')} ${display(ws, v.file)}`);
        for (const e of v.errors) ctx.out.error(`    ${issueLine(e)}`);
      }
      throw new CliError(
        EXIT.invalid,
        `${plural(invalid.length, 'flow')} invalid. Nothing was pushed.`,
      );
    }
    ctx.out.info(`Validated ${plural(flows.length, 'flow')}.`);

    const drifted = plans.filter((p) => p.drift && p.status !== 'unchanged');
    if (drifted.length > 0 && !bool(values, 'force')) {
      throw new CliError(EXIT.differences, drifted.map((p) => `✕ ${p.drift}`).join('\n'), {
        details: [
          'Run weir flows pull (add --draft to keep canvas drafts), merge, then push again. To overwrite, use --force.',
        ],
      });
    }

    const check = bool(values, 'check');
    if (ctx.out.json) {
      if (check) ctx.out.printJson(plansJson(ws, plans));
    } else printPlans(ctx, ws, plans, 'text');
    const pending = plans.filter((p) => p.status !== 'unchanged');
    if (check) return pending.length > 0 ? EXIT.differences : EXIT.ok;

    const results = await writeDrafts(ctx, ws, plans);
    if (bool(values, 'publish')) await publishPushed(ctx, ws, results, note);

    for (const r of results) {
      const local = flows.find((f) => f.file === r.file) as LocalFlow;
      ws.lock.flows[r.file] = {
        flowId: r.flow.id,
        version: r.flow.currentVersion,
        revision: r.flow.draftRevision,
        hash: local.hash,
      };
    }
    writeLock(ws.project.lockPath, ws.lock);
    if (ctx.out.json) {
      ctx.out.printJson(
        results.map((r) => ({
          file: display(ws, r.file),
          flowId: r.flow.id,
          created: r.created,
          published: r.published,
        })),
      );
    } else ctx.out.info(`Updated ${slash(relative(ws.project.root, ws.project.lockPath))}`);
    return EXIT.ok;
  },
};

// ---------------------------------------------------------------------------------------------
// Pull

interface PullOptions {
  names: readonly string[];
  all: boolean;
  draft: boolean;
  force: boolean;
}

function pullTargets(
  ctx: Context,
  ws: Workspace,
  items: readonly FlowSummary[],
  options: PullOptions,
): FlowSummary[] {
  if (options.names.length > 0) {
    return options.names.map((name) => {
      const found = items.find((f) => f.id === name || f.name.toLowerCase() === name.toLowerCase());
      if (!found) throw new CliError(EXIT.notFound, `No flow is called "${name}".`);
      return found;
    });
  }
  if (options.all) return [...items];
  const known = new Set(Object.values(ws.lock.flows).map((e) => e.flowId));
  const targets = items.filter((f) => known.has(f.id));
  if (targets.length === 0) {
    ctx.out.info('No flows in weir.lock.json yet. Name flows to pull, or use --all.');
  }
  return targets;
}

async function pullFlows(ctx: Context, ws: Workspace, options: PullOptions): Promise<number> {
  const { items } = await ws.client.flows.list({ status: 'all' });
  const targets = pullTargets(ctx, ws, items, options);
  if (targets.length === 0) return EXIT.ok;
  const agentNames: Record<string, string> = {};
  try {
    for (const agent of (await ws.client.agents.list()).items) agentNames[agent.id] = agent.name;
  } catch {
    // Comments only; pulling works without them.
  }
  mkdirSync(ws.project.flowsDir, { recursive: true });
  const taken = new Set([...Object.keys(ws.lock.flows), ...readdirSync(ws.project.flowsDir)]);
  const me = await ws.session.me();
  ctx.out.info(
    `Pulling ${plural(targets.length, 'flow')} from ${me.organisation.name} / ${me.workspace.name}`,
  );
  let skipped = 0;
  for (const summary of targets) {
    const detail = await ws.client.flows.get(summary.id);
    const useDraft = options.draft || detail.currentVersion === null;
    const definition = useDraft
      ? detail.draft
      : ((await ws.client.flows.version(detail.id, detail.currentVersion as number))
          .definition as unknown as Record<string, unknown>);
    const hash = definitionHash(definition);
    const known = fileForFlow(ws.lock, detail.id);
    const file = known ?? fileNameFor(detail.name, taken);
    taken.add(file);
    const path = join(ws.project.flowsDir, file);
    const entry = ws.lock.flows[file];
    if (existsSync(path) && !options.force) {
      const { flows } = await loadFlows(ws.project.flowsDir, [file], ws.project.flowsDir);
      const localHash = flows[0]?.hash;
      if (localHash !== hash && localHash !== entry?.hash) {
        skipped++;
        ctx.out.line(
          `  ${ctx.out.paint('red', '✕')} ${display(ws, file)}   local changes, skipped`,
        );
        ctx.out.line('    Push or discard them first, or run weir flows pull --force.');
        continue;
      }
    }
    const label = useDraft
      ? detail.currentVersion === null
        ? 'draft'
        : `v${detail.currentVersion} + unpublished changes`
      : `v${detail.currentVersion}`;
    const before = existsSync(path) ? readFileSync(path, 'utf8') : null;
    const code = generateSdkCode(definition as unknown as CodegenInput, {
      flowId: detail.id,
      name: detail.name,
      ...(detail.description ? { description: detail.description } : {}),
      versionLabel: label,
      agentNames,
    });
    writeFileSync(path, code);
    ws.lock.flows[file] = {
      flowId: detail.id,
      version: detail.currentVersion,
      revision: detail.draftRevision,
      hash,
    };
    const was =
      entry?.version && entry.version !== detail.currentVersion ? ` (was v${entry.version})` : '';
    const what = !known
      ? `${label}, new file`
      : before === code
        ? `${label}, unchanged`
        : `${label}${was}`;
    ctx.out.line(`  ${ctx.out.paint('green', '✓')} ${display(ws, file)}   ${what}`);
  }
  writeLock(ws.project.lockPath, ws.lock);
  ctx.out.info(`Updated ${slash(relative(ws.project.root, ws.project.lockPath))}`);
  return skipped > 0 ? EXIT.differences : EXIT.ok;
}

const flowsPull: CommandSpec = {
  path: ['flows', 'pull'],
  group: 'Flows',
  summary: 'Write workspace flows into the repository as TypeScript.',
  usage: 'weir flows pull [<name>…] [--all] [--draft] [--force]',
  args: { min: 0, max: 100 },
  options: {
    all: { type: 'boolean', description: 'Every flow of the workspace' },
    draft: { type: 'boolean', description: 'The latest draft instead of the live version' },
    force: { type: 'boolean', description: 'Overwrite files with local changes' },
  },
  async run(ctx, { values, positionals }) {
    const ws = await openWorkspace(ctx);
    return pullFlows(ctx, ws, {
      names: positionals,
      all: bool(values, 'all'),
      draft: bool(values, 'draft'),
      force: bool(values, 'force'),
    });
  },
};

// ---------------------------------------------------------------------------------------------
// List and publish

const flowsList: CommandSpec = {
  path: ['flows', 'list'],
  group: 'Flows',
  summary: 'Flows in the workspace and whether the repository has them.',
  usage: 'weir flows list [--json]',
  args: { min: 0, max: 0 },
  async run(ctx) {
    const { client } = await ctx.session();
    const result = await client.flows.list({ status: 'all' });
    if (ctx.out.json) {
      ctx.out.printJson(result);
      return EXIT.ok;
    }
    const project = await ctx.project();
    const lock = project ? readLock(project.lockPath, project.config.workspace) : null;
    ctx.out.table(
      ['NAME', 'STATUS', 'VERSION', 'DRAFT', 'IN REPO'],
      result.items.map((f) => {
        const file = lock ? fileForFlow(lock, f.id) : undefined;
        return [
          f.name,
          statusLabel(f.status),
          f.currentVersion === null ? '–' : String(f.currentVersion),
          f.hasUnpublishedChanges ? 'unpublished changes' : '–',
          file && project ? slash(relative(project.root, join(project.flowsDir, file))) : '–',
        ];
      }),
      (column, raw, padded) => (column === 1 ? ctx.out.status(padded, raw) : padded),
    );
    return EXIT.ok;
  },
};

const FLOW_ID = /^flw_[0-7][0-9a-hjkmnp-tv-z]{25}$/;

const flowsPublish: CommandSpec = {
  path: ['flows', 'publish'],
  group: 'Flows',
  summary: 'Make a flow’s draft the live version.',
  usage: 'weir flows publish <name|flw_id> [--note <text>] [--yes]',
  args: { min: 1, max: 1 },
  options: {
    note: {
      type: 'string',
      value: '<text>',
      description: `Change note (default "${DEFAULT_NOTE}")`,
    },
  },
  async run(ctx, { values, positionals }) {
    const note = checkNote(str(values, 'note') ?? DEFAULT_NOTE);
    const { client } = await ctx.session();
    const target = positionals[0] as string;
    let id = FLOW_ID.test(target) ? target : undefined;
    if (!id) {
      const { items } = await client.flows.list({ search: target });
      id = items.find((f) => f.name.toLowerCase() === target.toLowerCase())?.id;
      if (!id) throw new CliError(EXIT.notFound, `No flow is called "${target}".`);
    }
    const flow = await client.flows.get(id);
    const live = flow.currentVersion ? `v${flow.currentVersion} is live` : '';
    if (!flow.hasUnpublishedChanges) {
      ctx.out.info(`${flow.name} has no unpublished changes${live ? `; ${live}` : ''}.`);
      return EXIT.ok;
    }
    const ok = await confirm(
      ctx.terminal,
      `Publish the ${flow.name} draft${live ? ` (${live})` : ''}?\nNew runs use it at once; runs in progress keep their version. This is recorded in the ledger.`,
      { yes: ctx.flags.yes },
    );
    if (!ok) {
      ctx.out.info('Not published.');
      return EXIT.ok;
    }
    const published = await client.flows.publish(id, {
      expectedRevision: flow.draftRevision,
      note,
    });
    const project = await ctx.project();
    if (project) {
      const lock = readLock(project.lockPath, project.config.workspace);
      const file = fileForFlow(lock, id);
      const entry = file ? lock.flows[file] : undefined;
      if (file && entry) {
        lock.flows[file] = {
          ...entry,
          version: published.version.version,
          revision: published.flow.draftRevision,
        };
        writeLock(project.lockPath, lock);
      }
    }
    if (ctx.out.json) ctx.out.printJson(published);
    else {
      ctx.out.line(
        `${ctx.out.paint('green', '✓')} ${flow.name} v${published.version.version} active. Recorded in the ledger.`,
      );
    }
    return EXIT.ok;
  },
};

// ---------------------------------------------------------------------------------------------
// Init

function addDevDependencies(path: string): boolean {
  if (!existsSync(path)) return false;
  const pkg = JSON.parse(readFileSync(path, 'utf8')) as {
    devDependencies?: Record<string, string>;
  };
  const v = versions();
  pkg.devDependencies ??= {};
  pkg.devDependencies['@weirlabs/cli'] ??= `^${v.cli}`;
  pkg.devDependencies['@weirlabs/sdk'] ??= `^${v.sdk}`;
  writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);
  return true;
}

const init: CommandSpec = {
  path: ['init'],
  group: 'Project',
  summary: 'Set up flows as code in the current folder.',
  usage: 'weir init [--workspace <ws_id>] [--dir weir] [--pull]',
  args: { min: 0, max: 0 },
  options: {
    workspace: {
      type: 'string',
      value: '<ws_id>',
      description: 'Default: the current credential’s workspace',
    },
    dir: {
      type: 'string',
      value: '<dir>',
      description: 'Folder for flows and the lock file (default weir)',
    },
    pull: { type: 'boolean', description: 'Pull every flow straight away' },
  },
  async run(ctx, { values }) {
    const configPath = join(ctx.cwd, 'weir.config.ts');
    if (existsSync(configPath))
      throw new CliError(EXIT.usage, 'weir.config.ts already exists here.');
    const session = await ctx.session();
    const me = await session.me();
    const workspace = str(values, 'workspace') ?? me.workspace.id;
    if (workspace !== me.workspace.id) {
      throw new CliError(
        EXIT.notAllowed,
        `The credential is for ${me.workspace.id}, not ${workspace}. Sign in to that workspace with weir login --profile <name> first.`,
      );
    }
    const dir = slash(str(values, 'dir') ?? 'weir').replace(/\/+$/, '');
    const flowsDir = dir === 'weir' ? DEFAULT_FLOWS_DIR : `${dir}/flows`;
    const tick = ctx.out.paintErr('green', '✓');
    const via = session.profileName ? ` (profile "${session.profileName}")` : '';
    ctx.out.info(`Using ${me.organisation.name} / ${me.workspace.name}${via}.`);
    const hostLine =
      session.host !== DEFAULT_HOST ? `  host: ${JSON.stringify(session.host)},\n` : '';
    writeFileSync(
      configPath,
      `import { defineConfig } from "@weirlabs/cli/config";\n\nexport default defineConfig({\n${hostLine}  workspace: ${JSON.stringify(workspace)}, // flows here belong to this workspace\n  flowsDir: ${JSON.stringify(flowsDir)},\n});\n`,
    );
    ctx.out.info(`  ${tick} Created weir.config.ts`);
    mkdirSync(join(ctx.cwd, flowsDir), { recursive: true });
    const lockPath = join(ctx.cwd, dir, 'weir.lock.json');
    if (!existsSync(lockPath)) writeLock(lockPath, { workspace, flows: {} });
    ctx.out.info(`  ${tick} Created ${flowsDir}/ and ${dir}/weir.lock.json`);
    if (addDevDependencies(join(ctx.cwd, 'package.json'))) {
      ctx.out.info(
        `  ${tick} Added @weirlabs/sdk and @weirlabs/cli to devDependencies (run npm install)`,
      );
    }
    if (bool(values, 'pull')) {
      // Built from what was just written: importing weir.config.ts needs @weirlabs/cli installed.
      const project = projectFrom(configPath, { workspace, flowsDir });
      const ws: Workspace = {
        project,
        session,
        client: session.client,
        lock: readLock(project.lockPath, workspace),
      };
      await pullFlows(ctx, ws, { names: [], all: true, draft: false, force: false });
    }
    ctx.out.info('Next: edit a flow, run weir flows diff, then weir flows push.');
    return EXIT.ok;
  },
};

export const flowsCommands: CommandSpec[] = [
  init,
  flowsList,
  flowsPull,
  flowsValidate,
  flowsDiff,
  flowsPush,
  flowsPublish,
];
