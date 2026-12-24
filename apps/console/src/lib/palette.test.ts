import { describe, expect, it } from 'vitest';
import {
  NO_PALETTE_ABILITIES,
  type PaletteAbilities,
  paletteNavActions,
  paletteResultEntries,
} from './palette';

const BASE = '/nqg/ws_01';
const ALL: PaletteAbilities = {
  sendEvents: true,
  writeFlows: true,
  writeAgents: true,
  readLedger: true,
  manageMembers: true,
};

describe('paletteNavActions (T6.5, prototype shell §3.8)', () => {
  it('offers every action in the prototype order with its URL intent', () => {
    expect(paletteNavActions(BASE, ALL, true).map((a) => [a.label, a.href])).toEqual([
      ['Send a test event', `${BASE}/events?send=1`],
      ['Create a flow', `${BASE}/flows?new=1`],
      ['Create an agent', `${BASE}/agents?new=1`],
      ['Verify ledger integrity', `${BASE}/ledger?verify=1`],
      ['Invite a team member', `${BASE}/settings/members?invite=1`],
    ]);
  });

  it('offers the invite action now the Members tab exists (D-89, D-163)', () => {
    expect(paletteNavActions(BASE, ALL).map((a) => a.id)).toContain('action:invite');
    expect(paletteNavActions(BASE, ALL, false).map((a) => a.id)).not.toContain('action:invite');
  });

  it('leaves out what the role may not do (SPEC §2.1)', () => {
    expect(paletteNavActions(BASE, NO_PALETTE_ABILITIES)).toEqual([]);
    const viewer = { ...NO_PALETTE_ABILITIES, readLedger: true };
    expect(paletteNavActions(BASE, viewer).map((a) => a.label)).toEqual([
      'Verify ledger integrity',
    ]);
  });
});

describe('paletteResultEntries', () => {
  it('maps each group to its page, trailing text and order', () => {
    const entries = paletteResultEntries(BASE, {
      flows: [
        { id: 'flow_1', name: 'Late checkout', version: 3 },
        { id: 'flow_2', name: 'Draft flow', version: null },
      ],
      agents: [{ id: 'agt_1', name: 'Guest desk', model: 'claude-sonnet' }],
      contracts: [{ id: 'ctr_1', name: 'guest.checkout.late_request', version: 2 }],
      runs: [{ id: 'run_1', flowName: 'Late checkout' }],
      events: [{ id: 'evt_1', name: 'guest.checkout.late_request' }],
    });
    expect(entries.map((e) => [e.group, e.label, e.trail, e.trailMono, e.href])).toEqual([
      ['Flows', 'Late checkout', 'v3', false, `${BASE}/flows/flow_1`],
      ['Flows', 'Draft flow', 'Draft', false, `${BASE}/flows/flow_2`],
      ['Agents', 'Guest desk', 'claude-sonnet', false, `${BASE}/agents/agt_1`],
      ['Contracts', 'guest.checkout.late_request', 'v2', false, `${BASE}/contracts/ctr_1`],
      ['Runs', 'Late checkout', 'run_1', true, `${BASE}/runs/run_1`],
      ['Events', 'guest.checkout.late_request', 'evt_1', true, `${BASE}/events?event=evt_1`],
    ]);
    expect(entries.every((e) => e.matched)).toBe(true);
  });
});
