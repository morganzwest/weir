import { QUEUE_NAMES } from '@weir/schemas';
import { describe, expect, it, vi } from 'vitest';
import { type AgentTurnDeps, registerAgentTurnWorker } from './agent';
import { type KnowledgeWorkerDeps, registerKnowledgeWorker } from './knowledge-worker';
import type { WorkerBoss } from './workers';

// NOTIFY wakes a worker once per send and pg-boss then fetches one job per free slot; the rest of
// a burst (five documents of a source, the turns of a busy conversation) and every retry sent with
// startAfter wait for the poll, which pg-boss relaxes to 30 s while NOTIFY is active. A five
// document upload then took over a minute behind two at a time; the queues poll every 2 s instead.
function fakeBoss() {
  const options = new Map<string, unknown>();
  const boss = {
    createQueue: vi.fn(async () => {}),
    work: vi.fn(async (name: string, opts: unknown) => {
      options.set(name, opts);
      return name;
    }),
  };
  return { boss: boss as unknown as WorkerBoss, options };
}

describe('agent and knowledge workers poll at their base rate (D-121, D-123)', () => {
  it('works knowledge.ingest with a 2 s poll even while NOTIFY is active', async () => {
    const { boss, options } = fakeBoss();
    await registerKnowledgeWorker(boss, {} as KnowledgeWorkerDeps);
    expect(options.get(QUEUE_NAMES.knowledgeIngest)).toEqual({
      localConcurrency: 2,
      pollingIntervalSeconds: 2,
      notifyPollingIntervalSeconds: 2,
    });
  });

  it('works agent.turn with a 1 s poll so retry backoff keeps its time', async () => {
    const { boss, options } = fakeBoss();
    await registerAgentTurnWorker(boss, {} as AgentTurnDeps, { concurrency: 3 });
    expect(options.get(QUEUE_NAMES.agentTurn)).toEqual({
      localConcurrency: 3,
      pollingIntervalSeconds: 1,
      notifyPollingIntervalSeconds: 1,
    });
  });
});
