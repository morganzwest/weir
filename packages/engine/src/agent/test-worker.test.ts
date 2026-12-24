import { createFakeClock } from '@weir/testing';
import { describe, expect, it, vi } from 'vitest';
import { judgePrompt } from './test-judge';
import { agentTestRunHandler } from './test-worker';

// D-289, D-290: the worker drops malformed jobs; the judge reads the test as fenced, masked data.

describe('agent test worker', () => {
  it('drops a job with an invalid payload and logs only its ID', async () => {
    const warn = vi.fn();
    const logger = { warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const handler = agentTestRunHandler({
      clock: createFakeClock('2026-12-08T10:00:00.000Z'),
      logger: logger as never,
      keys: { resolve: async () => null },
      adapters: () => {
        throw new Error('no model call expected');
      },
      fakeProviders: true,
    });
    await expect(handler([{ id: 'job-1', data: { testRunId: 'nope' } }])).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      { queue: 'agent.test_run', jobId: 'job-1' },
      'dropped a job with an invalid payload',
    );
  });
});

describe('the judge prompt', () => {
  it('fences each part as data and masks personal data', () => {
    const masker = {
      mask: (text: string) => text.replaceAll('Amelia Hart', '[guestName]'),
      unmask: (t: string) => t,
    };
    const prompt = judgePrompt({
      expectation: 'Greets Amelia Hart by name',
      message: 'Hi, this is Amelia Hart.',
      observation: {
        action: 'called_contract',
        reply: 'Hello Amelia Hart, I have asked the team.',
        call: { contract: 'guest.issue.report', args: { guestName: 'Amelia Hart' } },
        blockedReason: null,
        latencyMs: 900,
      },
      masker: masker as never,
    });
    expect(prompt).not.toContain('Amelia Hart');
    for (const tag of ['expectation', 'guest_message', 'agent_action', 'agent_reply']) {
      expect(prompt).toContain(`<${tag}>`);
      expect(prompt).toContain(`</${tag}>`);
    }
    expect(prompt).toContain('Called a contract: guest.issue.report');
  });
});
