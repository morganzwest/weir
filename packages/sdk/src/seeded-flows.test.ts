// Round trip of every seeded flow (T5.6, D-186): the reference tenant's flows (`pnpm db:seed`)
// and the Phase 2 demo flows. For each, the Code view's TypeScript is transpiled and run against
// @weirlabs/sdk, and `toDefinition()` must give back the original definition, positions aside.
// The generated code is snapshotted so changes to the Code view are reviewed.

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { SAMPLE_WORKSPACES, type SampleFlowRefs, sampleFlowsFor } from '@weir/core';
import { flowDefinitionSchema, validateFlow } from '@weir/schemas';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { generateSdkCode } from './codegen';
import type { FlowDefinition } from './definition';
import * as sdk from './index';

/** Fixed IDs, so snapshots are stable (the seed uses the real ones). */
const id = (prefix: string, n: number) =>
  `${prefix}_01kbqz3t5ee8j9w0r5w1y2z3${n.toString().padStart(2, '0')}`;
const REFS = {
  contracts: {
    checkin: id('ctr', 1),
    issue: id('ctr', 2),
    refund: id('ctr', 3),
    dkIssue: id('ctr', 4),
    quote: id('ctr', 5),
  },
  agents: {
    ops: id('ag', 1),
    maint: id('ag', 2),
    guest: id('ag', 3),
    rev: id('ag', 4),
    dk: id('ag', 5),
    report: id('ag', 6),
    source: id('ag', 7),
  },
  knowledge: { sla: id('ks', 1), handbook: id('ks', 2), checkin: id('ks', 3), ngn: id('ks', 4) },
  connections: { smsGateway: 'conn_sms_gateway', payments: 'conn_payments' },
} as unknown as SampleFlowRefs;

interface Seeded {
  key: string;
  name: string;
  description: string;
  definition: FlowDefinition;
}

const demoDir = fileURLToPath(new URL('../../../infra/demo/phase-2/flows/', import.meta.url));
const demoFlows: Seeded[] = readdirSync(demoDir)
  .filter((file) => file.endsWith('.json'))
  .sort()
  .map((file) => {
    // Filled in as the seed script does (packages/core/scripts/seed.ts).
    const text = readFileSync(`${demoDir}${file}`, 'utf8')
      .replaceAll('$DEMO_STUB_CONNECTION_ID', 'conn_demo_stub')
      .replaceAll('$DEMO_STUB_BASE_URL', 'https://demo-stub.example');
    const parsed = JSON.parse(text) as Omit<Seeded, 'key'>;
    return { ...parsed, key: `demo/${file}` };
  });

const seeded: Seeded[] = [
  ...SAMPLE_WORKSPACES.flatMap((ws) =>
    sampleFlowsFor(ws, REFS).map((f) => ({
      key: `${ws}/${f.key}`,
      name: f.name,
      description: f.description,
      definition: f.definition as FlowDefinition,
    })),
  ),
  ...demoFlows,
];

/** Transpiles the generated module and runs it with `@weirlabs/sdk` resolved to this package. */
function runGenerated(code: string): sdk.Flow {
  const js = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} as { default?: sdk.Flow } };
  const require = (name: string) => {
    if (name !== '@weirlabs/sdk') throw new Error(`unexpected import ${name}`);
    return sdk;
  };
  runInNewContext(js, { require, module, exports: module.exports });
  const flow = module.exports.default;
  if (!flow) throw new Error('the generated module has no default export');
  return flow;
}

/** Positions aside; nodes and edges by ID (their order in the arrays carries no meaning). */
function comparable(def: FlowDefinition) {
  const byId = <T extends { id: string }>(items: T[]) =>
    [...items].sort((a, b) => a.id.localeCompare(b.id));
  return {
    ...def,
    nodes: byId(def.nodes.map(({ x: _x, y: _y, ...node }) => node)),
    edges: byId(def.edges),
  };
}

describe('generateSdkCode round trip of the seeded flows', () => {
  it('covers every seeded flow', () => {
    expect(seeded.length).toBeGreaterThanOrEqual(14);
  });

  for (const flow of seeded) {
    describe(flow.key, () => {
      const code = generateSdkCode(flow.definition, {
        flowId: id('flw', 1),
        name: flow.name,
        description: flow.description,
        versionLabel: 'v1',
      });

      it('generates the snapshotted TypeScript', async () => {
        await expect(code).toMatchFileSnapshot(
          `./__snapshots__/seeded/${flow.key.replace(/[/.]/g, '_')}.ts.snap`,
        );
      });

      it('builds the same definition again with @weirlabs/sdk', () => {
        const built = runGenerated(code).toDefinition();
        expect(comparable(built)).toEqual(comparable(flow.definition));
        // A valid seed stays valid: the built definition passes the schema and validateFlow.
        expect(flowDefinitionSchema.safeParse(flow.definition).success).toBe(true);
        expect(flowDefinitionSchema.safeParse(built).success).toBe(true);
        expect(validateFlow(built).errors).toEqual([]);
      });
    });
  }
});
