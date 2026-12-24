// Ledger entries the engine writes (SPEC §6.6, FR-90, D-95, D-104). The actor is the flow (the
// prototype's "actor flow"); subjects are the run or the step; summaries name flows and steps but
// never a person, an error or step data, which go into the redactable payload. Step outputs are
// anchored by their JCS hash rather than copied, so the chain proves what a step returned without
// duplicating personal data into the ledger.

import { beforeCommit, type TenantCtx, type Tx } from '@weir/db';
import { append, canonicalize, type LedgerInput, sha256Hex } from '@weir/ledger';
import {
  type FinalRunStatus,
  type LedgerEntryType,
  RUN_SUMMARY,
  runVersionLabel,
  type StepAgent,
} from '@weir/schemas';
import { notifyRun, type RunRow, type StepRow } from './store';

type LedgerRun = Pick<
  RunRow,
  | 'id'
  | 'workspaceId'
  | 'flowId'
  | 'flowName'
  | 'flowVersion'
  | 'draftRevision'
  | 'correlationId'
  | 'eventId'
  | 'test'
>;

function flowActor(run: LedgerRun): LedgerInput['actor'] {
  return { kind: 'flow', id: run.flowId, label: run.flowName };
}

function entry(
  run: LedgerRun,
  type: LedgerEntryType,
  subject: LedgerInput['subject'],
  summary: string,
  payload: Record<string, unknown>,
): LedgerInput {
  return {
    workspaceId: run.workspaceId,
    type,
    actor: flowActor(run),
    subject,
    correlationId: run.correlationId,
    summary,
    payload,
  };
}

/** sha256_hex(JCS(value)): anchors a step output in the ledger without copying it. */
export function outputHash(output: unknown): string {
  return sha256Hex(canonicalize(output ?? null));
}

/**
 * Appends and wakes live subscribers of the workspace (the hub reads the ledger, D-90). The append
 * is deferred to the end of the transaction (D-179): ledger_append() holds the workspace's ledger
 * lock until commit, and the engine's checkpoint transactions do more work after recording, which
 * serialised every publish and checkpoint of the workspace behind it under load (T8.3).
 */
async function write(tx: Tx, tenant: TenantCtx, input: LedgerInput, run: LedgerRun) {
  await beforeCommit(tx, async () => {
    await append(tx, tenant, input);
    await notifyRun(tx, run.workspaceId, run.id);
  });
}

/** `run.started` when a run leaves the queue for the first time (FR-76, D-103). */
export async function ledgerRunStarted(
  tx: Tx,
  tenant: TenantCtx,
  run: LedgerRun,
  eventName: string,
  replayOf: string | null,
): Promise<void> {
  const version = runVersionLabel(run.flowVersion, run.draftRevision);
  await write(
    tx,
    tenant,
    entry(
      run,
      'run.started',
      { kind: 'run', id: run.id },
      RUN_SUMMARY.started(run.flowName, version, eventName),
      {
        flowId: run.flowId,
        version: run.flowVersion,
        draftRevision: run.draftRevision,
        eventId: run.eventId,
        test: run.test,
        replayOf,
      },
    ),
    run,
  );
}

/** `run.completed | failed | rejected | cancelled` (SPEC §6.6). */
export async function ledgerRunFinished(
  tx: Tx,
  tenant: TenantCtx,
  run: LedgerRun & Pick<RunRow, 'tokens' | 'costMicroPence'>,
  status: FinalRunStatus,
  details: { durationMs: number | null; steps: number; error: string | null },
): Promise<void> {
  await write(
    tx,
    tenant,
    entry(
      run,
      `run.${status}`,
      { kind: 'run', id: run.id },
      RUN_SUMMARY.finished(run.flowName, status, details.durationMs),
      {
        flowId: run.flowId,
        version: run.flowVersion,
        steps: details.steps,
        tokens: run.tokens,
        costMicroPence: run.costMicroPence,
        durationMs: details.durationMs,
        error: details.error,
      },
    ),
    run,
  );
}

/** `step.completed` with the output's hash and the port the run left through. */
export async function ledgerStepCompleted(
  tx: Tx,
  tenant: TenantCtx,
  run: LedgerRun,
  step: Pick<StepRow, 'id' | 'nodeId' | 'name' | 'type' | 'attempt'>,
  details: { output: unknown; port: string },
): Promise<void> {
  await write(
    tx,
    tenant,
    entry(
      run,
      'step.completed',
      { kind: 'step', id: step.id },
      RUN_SUMMARY.stepCompleted(step.name),
      {
        runId: run.id,
        nodeId: step.nodeId,
        type: step.type,
        attempt: step.attempt,
        port: details.port,
        outputHash: outputHash(details.output),
      },
    ),
    run,
  );
}

/** `step.retry`: an attempt failed and another is scheduled (FR-72). */
export async function ledgerStepRetry(
  tx: Tx,
  tenant: TenantCtx,
  run: LedgerRun,
  step: Pick<StepRow, 'id' | 'nodeId' | 'name' | 'type' | 'attempt'>,
  details: { error: string; retryAt: string; delayMs: number },
): Promise<void> {
  await write(
    tx,
    tenant,
    entry(
      run,
      'step.retry',
      { kind: 'step', id: step.id },
      RUN_SUMMARY.stepRetry(step.name, step.attempt),
      {
        runId: run.id,
        nodeId: step.nodeId,
        type: step.type,
        attempt: step.attempt,
        error: details.error,
        retryAt: details.retryAt,
        delayMs: details.delayMs,
      },
    ),
    run,
  );
}

/** `step.failed`: no attempts left, or the failure cannot heal (FR-72). */
export async function ledgerStepFailed(
  tx: Tx,
  tenant: TenantCtx,
  run: LedgerRun,
  step: Pick<StepRow, 'id' | 'nodeId' | 'name' | 'type' | 'attempt'>,
  details: { error: string; attempts: number },
): Promise<void> {
  await write(
    tx,
    tenant,
    entry(
      run,
      'step.failed',
      { kind: 'step', id: step.id },
      RUN_SUMMARY.stepFailed(step.name, details.attempts),
      {
        runId: run.id,
        nodeId: step.nodeId,
        type: step.type,
        attempt: step.attempt,
        attempts: details.attempts,
        error: details.error,
      },
    ),
    run,
  );
}

/** The agent actor of agent step entries (the prototype's "actor agent"). */
function agentActor(agent: { id: string; name: string }): LedgerInput['actor'] {
  return { kind: 'agent', id: agent.id, label: agent.name };
}

/**
 * `agent.decision` in place of `step.completed` for an agent step (prototype sim-engine §2.8,
 * D-125): the decision code, the model, the chunk IDs and usage. The reason and text the agent
 * wrote are anchored by the output hash, never copied (D-95).
 */
export async function ledgerAgentDecision(
  tx: Tx,
  tenant: TenantCtx,
  run: LedgerRun,
  step: Pick<StepRow, 'id' | 'nodeId' | 'name' | 'type' | 'attempt'>,
  details: {
    agent: StepAgent;
    agentName: string;
    decision: string;
    output: unknown;
    port: string;
  },
): Promise<void> {
  const { agent } = details;
  await write(
    tx,
    tenant,
    {
      ...entry(
        run,
        'agent.decision',
        { kind: 'step', id: step.id },
        `${details.agentName} decided ${details.decision} in ${step.name}`,
        {
          runId: run.id,
          nodeId: step.nodeId,
          type: step.type,
          attempt: step.attempt,
          port: details.port,
          outputHash: outputHash(details.output),
          agentId: agent.agentId,
          decision: details.decision,
          provider: agent.provider,
          model: agent.model,
          promptHash: agent.promptHash,
          chunkIds: agent.retrievedChunkIds,
          tokensIn: agent.tokensIn,
          tokensOut: agent.tokensOut,
          costMicroPence: agent.costMicroPence,
          calls: agent.calls ?? 1,
          piiMasked: agent.piiMasked ?? 0,
        },
      ),
      actor: agentActor({ id: agent.agentId, name: details.agentName }),
    },
    run,
  );
}

/** `agent.fallback` when the organisation's fallback model answered an agent step (FR-48, D-21). */
export async function ledgerAgentFallback(
  tx: Tx,
  tenant: TenantCtx,
  run: LedgerRun,
  step: Pick<StepRow, 'id' | 'nodeId'>,
  details: {
    agent: StepAgent & { fallbackFrom: { provider: string; model: string } };
    agentName: string;
  },
): Promise<void> {
  const { agent } = details;
  await write(
    tx,
    tenant,
    {
      ...entry(
        run,
        'agent.fallback',
        { kind: 'step', id: step.id },
        `${details.agentName} used the fallback model ${agent.model}`,
        {
          runId: run.id,
          stepId: step.id,
          nodeId: step.nodeId,
          agentId: agent.agentId,
          fromProvider: agent.fallbackFrom.provider,
          fromModel: agent.fallbackFrom.model,
          toProvider: agent.provider,
          toModel: agent.model,
        },
      ),
      actor: agentActor({ id: agent.agentId, name: details.agentName }),
    },
    run,
  );
}
