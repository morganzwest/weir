import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FlowDetail } from '@weirlabs/sdk';
import { describe, expect, it } from 'vitest';
import { planFor } from '../commands/flows';
import { tempDir } from '../test-helpers';
import { diffDefinitions } from './diff';
import { canonicalJson, definitionHash } from './hash';
import { fileNameFor, type LocalFlow } from './load';
import { fileForFlow, readLock, writeLock } from './lock-file';

const def = (over: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  trigger: { kind: 'event', name: 'guest.issue.report' },
  settings: { retries: 3, timeoutMinutes: 60, concurrency: 20, idempotency: '' },
  nodes: [
    { id: 'n1', type: 'trigger', name: 'Trigger', x: 0, y: 0, cfg: {} },
    {
      id: 'n2',
      type: 'agent',
      name: 'Classify severity',
      x: 10,
      y: 20,
      cfg: { instruction: 'Classify' },
    },
  ],
  edges: [{ id: 'e1', from: 'n1', to: 'n2', port: 'out' }],
  ...over,
});

describe('hash', () => {
  it('is RFC 8785 canonical', () => {
    expect(canonicalJson({ b: 1, a: [true, null, 'x'], c: { z: 1.5, y: undefined } })).toBe(
      '{"a":[true,null,"x"],"b":1,"c":{"z":1.5}}',
    );
  });

  it('ignores canvas positions and key order', () => {
    const moved = def();
    (moved.nodes[1] as { x: number }).x = 500;
    expect(definitionHash(moved)).toBe(definitionHash(def()));
    expect(definitionHash(def())).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(definitionHash(def({ settings: { retries: 1 } }))).not.toBe(definitionHash(def()));
  });
});

describe('diff', () => {
  it('reports steps added, removed and changed, settings and connections', () => {
    const after = def({
      settings: { retries: 3, timeoutMinutes: 30, concurrency: 20, idempotency: '' },
      nodes: [
        { id: 'n1', type: 'trigger', name: 'Trigger', x: 0, y: 0, cfg: {} },
        {
          id: 'n2',
          type: 'agent',
          name: 'Classify severity',
          x: 0,
          y: 0,
          cfg: { instruction: 'Classify better' },
        },
        { id: 'n9', type: 'message', name: 'Notify duty manager', x: 0, y: 0, cfg: {} },
      ],
      edges: [
        { id: 'e1', from: 'n1', to: 'n2', port: 'out' },
        { id: 'e2', from: 'n2', to: 'n9', port: 'out' },
      ],
    });
    const changes = diffDefinitions(def(), after);
    expect(changes).toEqual([
      { kind: 'changed', target: 'settings', detail: 'timeoutMinutes 60 → 30' },
      {
        kind: 'changed',
        target: 'n2 Classify severity',
        detail: 'instruction Classify → Classify better; connections none → out→n9',
      },
      { kind: 'added', target: 'n9 Notify duty manager', detail: 'message' },
    ]);
    expect(diffDefinitions(after, def()).some((c) => c.kind === 'removed')).toBe(true);
    expect(diffDefinitions(def(), def())).toEqual([]);
  });
});

describe('lock file', () => {
  it('round-trips, sorted, and refuses another workspace', () => {
    const path = join(tempDir(), 'weir', 'weir.lock.json');
    writeLock(path, {
      workspace: 'ws_a',
      flows: {
        'b.ts': { flowId: 'flw_b', version: 2, revision: 4, hash: 'sha256:b' },
        'a.ts': { flowId: 'flw_a', version: null, revision: 1, hash: 'sha256:a' },
      },
    });
    const lock = readLock(path, 'ws_a');
    expect(Object.keys(lock.flows)).toEqual(['a.ts', 'b.ts']);
    expect(fileForFlow(lock, 'flw_b')).toBe('b.ts');
    expect(() => readLock(path, 'ws_b')).toThrow(/one folder per workspace/);
    expect(readLock(join(tempDir(), 'none.json'), 'ws_c')).toEqual({
      workspace: 'ws_c',
      flows: {},
    });
  });

  it('names files in kebab case, uniquely', () => {
    expect(fileNameFor('Maintenance triage', new Set())).toBe('maintenance-triage.ts');
    expect(fileNameFor('Maintenance triage', new Set(['maintenance-triage.ts']))).toBe(
      'maintenance-triage-2.ts',
    );
    expect(fileNameFor('Café: early check-in!', new Set())).toBe('cafe-early-check-in.ts');
  });
});

describe('push plans', () => {
  const local = (definition: Record<string, unknown>): LocalFlow => ({
    file: 'f.ts',
    path: '/f.ts',
    flow: {
      id: undefined,
      name: 'Triage',
      description: undefined,
      toDefinition: () => definition as never,
    },
    definition: definition as never,
    hash: definitionHash(definition),
  });
  const remote = (draft: Record<string, unknown>): FlowDetail =>
    ({
      id: 'flw_1',
      name: 'Triage',
      description: '',
      draft,
      draftRevision: 3,
      currentVersion: 2,
    }) as unknown as FlowDetail;

  it('is new without a remote and unchanged when hashes match', () => {
    expect(planFor(local(def()), null, undefined).status).toBe('new');
    expect(planFor(local(def()), remote(def()), definitionHash(def())).status).toBe('unchanged');
  });

  it('flags canvas drift only when the remote differs from both the lock and the repository', () => {
    const repo = def({
      settings: { retries: 1, timeoutMinutes: 60, concurrency: 20, idempotency: '' },
    });
    const canvas = def({
      settings: { retries: 5, timeoutMinutes: 60, concurrency: 20, idempotency: '' },
    });
    const locked = definitionHash(def());
    expect(planFor(local(repo), remote(def()), locked).drift).toBeNull();
    expect(planFor(local(repo), remote(canvas), locked).drift).toMatch(/changed on the canvas/);
    expect(planFor(local(repo), remote(canvas), undefined).drift).toMatch(/not in weir.lock.json/);
  });
});

describe('loading flow files', () => {
  it('imports TypeScript flow files with the SDK and reports bad ones', async () => {
    const { loadFlows } = await import('./load');
    const dir = tempDir();
    const flowsDir = join(dir, 'flows');
    mkdirSync(flowsDir);
    // The SDK resolves from this package; flow files in a real repo import it the same way.
    const sdk = import.meta.resolve('@weirlabs/sdk');
    writeFileSync(
      join(flowsDir, 'ok.ts'),
      `import { event, flow } from ${JSON.stringify(sdk)};\nexport default flow({ name: "Ok", trigger: event("guest.issue.report") }, ({ step }) => {\n  step.emit("Emit", { name: "x.y", data: {} });\n});\n`,
    );
    writeFileSync(join(flowsDir, 'bad.ts'), 'export default 42;\n');
    const { flows, problems } = await loadFlows(flowsDir);
    expect(flows.map((f) => f.flow.name)).toEqual(['Ok']);
    expect(flows[0]?.hash).toMatch(/^sha256:/);
    expect(problems).toEqual([
      { file: 'bad.ts', message: 'The default export is not a flow(...) from @weirlabs/sdk.' },
    ]);
  });
});
