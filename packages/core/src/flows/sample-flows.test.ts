import { isId } from '@weir/db';
import {
  flowDefinitionSchema,
  normaliseFlowDefinition,
  parseDelay,
  templateReferenceProblems,
} from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { SAMPLE_CONTRACTS } from '../contracts/sample-contracts';
import { flowJsonHash } from './access';
import { newSampleFlowRefs, SAMPLE_WORKSPACES, sampleFlowsFor } from './sample-flows';

const refs = newSampleFlowRefs();
const all = SAMPLE_WORKSPACES.flatMap((ws) => sampleFlowsFor(ws, refs));

describe('sample flows', () => {
  it('builds the ten prototype flows in their workspaces', () => {
    expect(all.map((f) => `${f.workspace}/${f.key}`)).toEqual([
      'arvel/f_checkin',
      'arvel/f_maint',
      'arvel/f_dispatch',
      'arvel/f_reply',
      'arvel/f_refund',
      'arvel/f_welcome',
      'arvel/f_late',
      'ndk/f_dk_issue',
      'ndk/f_digest',
      'ngn/f_quote',
    ]);
    expect(all.filter((f) => f.status === 'draft').map((f) => f.key)).toEqual(['f_late']);
    for (const flow of all) {
      expect(flow.status === 'active', flow.key).toBe(flow.note !== null);
    }
  });

  it.each(all.map((f) => [f.key, f] as const))('%s is a valid, normalised definition', (_, f) => {
    const parsed = flowDefinitionSchema.safeParse(f.definition);
    expect(parsed.error?.issues ?? []).toEqual([]);
    // Already normalised, so publishing stores exactly what the seed wrote.
    const normalised = normaliseFlowDefinition(parsed.data ?? f.definition);
    expect(flowJsonHash(normalised)).toBe(flowJsonHash(f.definition));
  });

  it.each(all.map((f) => [f.key, f] as const))(
    '%s reads only upstream steps and declared, fitting fields (D-153)',
    (_, f) => {
      const live = (name: string) =>
        SAMPLE_CONTRACTS.find((c) => c.workspace === f.workspace && c.name === name)?.versions.at(
          -1,
        )?.fields;
      const trigger = f.definition.trigger;
      const problems = templateReferenceProblems(f.definition, {
        triggerFields: trigger.kind === 'contract' ? live(trigger.name) : undefined,
        contractFields: live,
      });
      expect(problems.map((p) => p.message)).toEqual([]);
    },
  );

  it('references the given contracts, agents, sources and connections', () => {
    const text = JSON.stringify(all);
    for (const id of [
      ...Object.values(refs.contracts),
      ...Object.values(refs.agents),
      ...Object.values(refs.knowledge),
      ...Object.values(refs.connections),
    ]) {
      expect(text).toContain(id);
    }
    expect(Object.values(refs.contracts).every((id) => isId('ctr', id))).toBe(true);
    const checkin = all.find((f) => f.key === 'f_checkin');
    expect(checkin?.definition.trigger).toEqual({
      kind: 'contract',
      name: 'guest.checkin.early_request',
      contractId: refs.contracts.checkin,
    });
  });

  it('maps every emitted field explicitly (D-18)', () => {
    for (const flow of all) {
      for (const node of flow.definition.nodes) {
        if (node.type !== 'emit') continue;
        expect(Object.keys(node.cfg.data ?? {}).length, `${flow.key} ${node.name}`).toBeGreaterThan(
          0,
        );
      }
    }
  });

  it('waits until three days before arrival in the welcome flow (D-11)', () => {
    const welcome = all.find((f) => f.key === 'f_welcome');
    const delay = welcome?.definition.nodes.find((n) => n.type === 'delay');
    expect(delay?.cfg).toEqual({ duration: 'until {{ steps["Enrich booking"].arrival }} - P3D' });
    expect(parseDelay('until {{ steps["Enrich booking"].arrival }} - P3D').ok).toBe(true);
    expect(welcome?.definition.settings.timeoutMinutes).toBe(527_040);
  });

  it('names the schedule trigger step like the prototype', () => {
    const digest = all.find((f) => f.key === 'f_digest');
    expect(digest?.definition.nodes[0]).toMatchObject({
      type: 'trigger',
      name: 'Schedule: 07:00 daily',
      cfg: { kind: 'schedule', name: 'schedule.daily_digest', cron: '0 7 * * *' },
    });
  });
});
