// Draft test runs from the flow builder (SPEC FR-67, D-16, D-32, D-152; prototype build-pages §3.8).
//
// The saved draft at `expectedRevision` is validated against the workspace and must at least
// parse as a definition; errors that do not stop parsing (an agent that is paused, a branch left
// open) are allowed, because the dialog warns and "the run may stop at a broken step". The trigger
// event goes through gateway.publish() (golden rule 2) with `test: true` as the signed-in person.
// Inside the publish transaction a router starts every other matching flow as test traffic,
// excluding this flow's live version, and then queues one run of the draft: `test true`,
// `flow_version null`, `draft_revision` and the normalised draft as its snapshot. A blocked event
// starts nothing and the dialog shows the checks. Emit steps are dry-run in the engine (FR-67), and so
// are changes to other systems unless the person chose to run the test for real (ADR 0009).

import { authorize } from '@weir/auth/authz';
import {
  type CorrelationId,
  type EventId,
  type FlowId,
  isId,
  type JobQueue,
  jobQueue,
  newId,
  type RunId,
  schema,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  createFlowRouter,
  type GatewayDeps,
  publish,
  type RouteResult,
  type Router,
  systemClock,
} from '@weir/gateway';
import {
  Conflict,
  type EventCheck,
  FLOW_STORAGE_COPY,
  type FlowDefinition,
  type FlowValidation,
  NotFound,
  normaliseFlowDefinition,
  QUEUE_NAMES,
  type TestEffects,
  triggerNodeOf,
  ValidationFailed,
  validateFlow,
  type WeirEvent,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq, isNull } from 'drizzle-orm';
import { assertFlowAccess, assertFlowId, type FlowActor } from './access';
import { loadFlowValidationContext } from './validate';

const { flows, runs } = schema;

/** Who starts a test run: a builder, signed in (the event's `human` source, D-32). */
export interface FlowTester extends FlowActor {
  user: { id: string; name: string };
}

export interface FlowTestRunInput {
  /** The saved draft revision the builder shows; a newer save is a conflict. */
  expectedRevision: number;
  /** The trigger payload (`event.data`). */
  data: Record<string, unknown>;
  /** ADR 0009: `real` sends changes to other systems. Simulated when omitted. */
  effects?: TestEffects;
}

export interface FlowTestRunDeps extends Partial<Pick<GatewayDeps, 'clock' | 'checks'>> {
  queue?: JobQueue;
}

export interface FlowTestRunResult {
  accepted: boolean;
  eventId: string;
  /** The draft run; null when the gateway blocked the event. */
  runId: string | null;
  checks: EventCheck[];
  /** Errors in the draft that did not stop the run from starting (the dialog warned). */
  errorCount: number;
}

/** Copy for test runs (build-pages §3.8, D-32, D-152). */
export const FLOW_TEST_RUN_COPY = {
  notRunnable: 'This draft cannot run yet. Validate it and fix the errors first.',
  dataNotObject: 'The trigger payload must be a JSON object.',
  sourceSuffix: ' (test)',
} as const;

const LABEL_MAX = 200;

function testerLabel(name: string): string {
  const base = name.trim() || 'Person';
  const suffix = FLOW_TEST_RUN_COPY.sourceSuffix;
  return `${base.slice(0, LABEL_MAX - suffix.length)}${suffix}`;
}

interface Runnable {
  definition: FlowDefinition;
  triggerNodeId: string;
  validation: FlowValidation;
}

/** Loads and validates the saved draft; refuses a draft that does not parse as a definition. */
async function runnableDraft(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  flowId: FlowId,
  expectedRevision: number,
): Promise<Runnable> {
  return withTenant(tenant, async (tx) => {
    const [flow] = await tx
      .select({ draft: flows.draft, draftRevision: flows.draftRevision })
      .from(flows)
      .where(
        and(eq(flows.id, flowId), eq(flows.workspaceId, workspaceId), isNull(flows.deletedAt)),
      );
    if (!flow) throw new NotFound(FLOW_STORAGE_COPY.notFound);
    if (flow.draftRevision !== expectedRevision) {
      throw new Conflict(FLOW_STORAGE_COPY.draftConflict);
    }
    const context = await loadFlowValidationContext(
      tx,
      tenant.orgId,
      workspaceId,
      flow.draft,
      flowId,
    );
    const validation = validateFlow(flow.draft, context);
    const definition = validation.definition
      ? normaliseFlowDefinition(validation.definition)
      : undefined;
    const trigger = definition ? triggerNodeOf(definition) : undefined;
    if (!definition || !trigger) {
      throw new ValidationFailed(
        FLOW_TEST_RUN_COPY.notRunnable,
        validation.errors.map((issue) => ({
          path: issue.path ?? issue.nodeId ?? 'draft',
          message: issue.message,
        })),
      );
    }
    return { definition, triggerNodeId: trigger.id, validation };
  });
}

/**
 * A router that routes the event as usual except to `flowId`, then queues the draft run. Runs in
 * the publish transaction, so the event, its runs and their jobs commit together.
 */
function draftTestRouter(
  flowId: FlowId,
  revision: number,
  runnable: Runnable,
  queue: JobQueue,
  started: { runId: RunId | null },
): Router {
  const others = createFlowRouter({ queue, excludeFlowId: flowId });
  return {
    async route(tx: Tx, tenant: TenantCtx, event: WeirEvent): Promise<RouteResult> {
      const result = await others.route(tx, tenant, event);
      if (event.status !== 'accepted') return result;
      // The draft must still be the one that was validated (D-16: the run names its revision).
      const [flow] = await tx
        .select({ draftRevision: flows.draftRevision })
        .from(flows)
        .where(and(eq(flows.id, flowId), isNull(flows.deletedAt)))
        .for('share');
      if (!flow) throw new NotFound(FLOW_STORAGE_COPY.notFound);
      if (flow.draftRevision !== revision) throw new Conflict(FLOW_STORAGE_COPY.draftConflict);

      const runId = newId('run');
      await tx.insert(runs).values({
        id: runId,
        orgId: tenant.orgId,
        workspaceId: event.workspaceId as WorkspaceId,
        flowId,
        flowVersion: null,
        draftRevision: revision,
        snapshot: runnable.definition as unknown as Record<string, unknown>,
        eventId: event.id as EventId,
        correlationId: event.correlationId as CorrelationId,
        hop: event.hop,
        status: 'queued',
        cursor: runnable.triggerNodeId,
        test: true,
        idempotencyKey: null,
        createdAt: event.ts,
        updatedAt: event.ts,
      });
      await queue.send(tx, QUEUE_NAMES.runStart, { runId }, { singletonKey: runId });
      started.runId = runId;
      return { ...result, runIds: [runId, ...result.runIds] };
    },
  };
}

/**
 * Starts a test run of the saved draft (FR-67). Needs `flows:write` and `events:send` (Owner,
 * Admin, Builder). A blocked trigger event is a result (`accepted: false`), not an error.
 */
export async function startFlowTestRun(
  tester: FlowTester,
  workspaceId: WorkspaceId,
  flowId: string,
  input: FlowTestRunInput,
  deps: FlowTestRunDeps = {},
): Promise<FlowTestRunResult> {
  assertFlowAccess(tester, workspaceId, 'flows:write');
  authorize(tester, 'events:send');
  assertFlowId(flowId);
  const { tenant } = tester;
  // D-78: the session principal must be the tenant context's user and the event source.
  if (!isId('usr', tester.user.id) || tenant.userId !== tester.user.id) {
    throw new NotFound('Workspace not found.');
  }
  const userId = tester.user.id as UserId;
  const { data, expectedRevision } = input;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new ValidationFailed(FLOW_TEST_RUN_COPY.dataNotObject, [
      { path: 'data', message: FLOW_TEST_RUN_COPY.dataNotObject },
    ]);
  }
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    throw new Conflict(FLOW_STORAGE_COPY.draftConflict);
  }

  return span('flow.test_run', { orgId: tenant.orgId, workspaceId }, async () => {
    const runnable = await runnableDraft(tenant, workspaceId, flowId, expectedRevision);
    const started: { runId: RunId | null } = { runId: null };
    const result = await publish(
      tenant,
      {
        workspaceId,
        name: runnable.definition.trigger.name,
        data,
        source: { kind: 'human', id: userId, label: testerLabel(tester.user.name) },
        principal: { kind: 'session', userId },
        test: true,
        ...(input.effects === 'real' ? { meta: { testEffects: 'real' as const } } : {}),
      },
      {
        clock: deps.clock ?? systemClock,
        router: draftTestRouter(
          flowId,
          expectedRevision,
          runnable,
          deps.queue ?? jobQueue,
          started,
        ),
        ...(deps.checks ? { checks: deps.checks } : {}),
      },
    );
    return {
      accepted: result.accepted,
      eventId: result.event.id,
      runId: result.accepted ? started.runId : null,
      checks: result.checks,
      errorCount: runnable.validation.errors.length,
    };
  });
}
