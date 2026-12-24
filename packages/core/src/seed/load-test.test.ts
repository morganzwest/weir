// The load workspace's flows (T8.3) must be publishable as written: the setup script publishes
// them through publishFlow, which runs the same validation.

import { validateFlow } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { LOAD_EVENTS, LOAD_FLOWS, LOAD_POLICY, LOAD_STEP_COUNTS } from './load-test';

describe('load test flows', () => {
  it.each(LOAD_FLOWS.map((f) => [f.name, f] as const))('%s validates', (_name, file) => {
    const result = validateFlow(file.definition);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('subscribes to the chain and chaos events only, never the gateway ping', () => {
    const triggers = LOAD_FLOWS.map(
      (f) => (f.definition as { trigger: { name: string } }).trigger.name,
    );
    expect(triggers).toEqual([LOAD_EVENTS.chain, LOAD_EVENTS.chaos]);
    expect(triggers).not.toContain(LOAD_EVENTS.gateway);
  });

  it('has the step counts the chaos verdict expects and room for 200 concurrent runs', () => {
    const [chain, chaos] = LOAD_FLOWS.map(
      (f) => f.definition as { nodes: { type: string }[]; settings: { concurrency: number } },
    );
    expect(chain?.nodes.filter((n) => n.type !== 'trigger')).toHaveLength(LOAD_STEP_COUNTS.chain);
    expect(chaos?.nodes.filter((n) => n.type !== 'trigger')).toHaveLength(LOAD_STEP_COUNTS.chaos);
    expect(chaos?.settings.concurrency).toBeGreaterThanOrEqual(200);
  });

  it('raises the rate limits to cover 50 events a second from one key (NFR-01)', () => {
    expect(LOAD_POLICY.rateLimit).toBeGreaterThanOrEqual(50 * 60);
    expect(LOAD_POLICY.sourceRateLimit).toBeGreaterThanOrEqual(50 * 60);
  });
});
