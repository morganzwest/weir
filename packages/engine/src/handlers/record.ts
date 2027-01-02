// Record step (SPEC §6.3 record, §7.3, D-17, D-97, D-106): reads or writes a record in a connected
// system through its connector, passing the side-effect key `runId:nodeId:firstAttempt`.
//
// Outputs: get `{ ...record, found: true }` or `{ found: false }`; create `{ ...record,
// created: true }`; update `{ ...record, updated: true }` (a missing record fails the step);
// delete `{ deleted }`.
//
// In a test run that simulates changes (ADR 0009) create, update and delete are checked and recorded
// but not sent: the output has `dryRun: true` and the fields of the step's sample response.

import {
  parseSampleRecord,
  type RecordOp,
  renderTemplateRecord,
  renderTemplateText,
  simulatesChanges,
  type TemplateWarning,
} from '@weir/schemas';
import {
  type Connector,
  ConnectorError,
  type ConnectorRegistry,
  type ConnectorResult,
  connectorOperation,
} from '../connectors';
import type { StepHandlerEntry, StepLogInput, StepOutcome } from '../types';

/** One connector call; slower systems should answer asynchronously. */
const RECORD_TIMEOUT_MS = 30_000;

/** Step copy (British English; names systems, objects and operations, never keys or values). */
export const RECORD_COPY = {
  unknownConnector: (connector: string) =>
    `The ${connector} system is not available. Choose another system for this step.`,
  unknownObject: (label: string, object: string) => `${label} has no ${object} records.`,
  emptyKey: 'The record key is empty after filling in the values.',
  notFound: (label: string, object: string) => `No ${object} with that key was found in ${label}.`,
  unavailable: (label: string) => `${label} did not answer. The step will try again.`,
  dryRun: (label: string, op: RecordOp, object: string) =>
    `Test run: ${label} ${op} ${object} was not sent (dry run)`,
  done: (label: string, op: RecordOp, object: string, outcome: string) =>
    `${label} ${op} ${object}: ${outcome}`,
} as const;

const warningLogs = (warnings: readonly TemplateWarning[]): StepLogInput[] =>
  warnings.map((w) => ({ level: 'warn', msg: w.message }));

function output(op: RecordOp, result: ConnectorResult): Record<string, unknown> | null {
  const record = result.record ?? {};
  switch (op) {
    case 'get':
      return result.found ? { ...record, found: true } : { found: false };
    case 'create':
      return { ...record, created: true };
    case 'update':
      return result.found ? { ...record, updated: true } : null;
    case 'delete':
      return { deleted: result.found };
  }
}

function outcomeWord(op: RecordOp, result: ConnectorResult): string {
  if (op === 'create') return 'created';
  if (op === 'get') return result.found ? 'found' : 'not found';
  if (op === 'update') return result.found ? 'updated' : 'not found';
  return result.found ? 'deleted' : 'nothing to delete';
}

/** The record step handler over `connectors` (CONVENTIONS §7: no database writes of its own). */
export function createRecordHandler(connectors: ConnectorRegistry): StepHandlerEntry<'record'> {
  return {
    timeoutMs: () => RECORD_TIMEOUT_MS,
    async run(node, context, deps): Promise<StepOutcome> {
      const { cfg } = node;
      const key = renderTemplateText(cfg.key, context.template);
      const fields = renderTemplateRecord(cfg.fields ?? {}, context.template);
      const input = {
        connector: cfg.connector,
        op: cfg.op,
        object: cfg.object,
        key: key.value,
        ...(cfg.fields ? { fields: fields.value } : {}),
      };
      const logs = warningLogs([...key.warnings, ...fields.warnings]);
      const fail = (error: string, retryable: boolean): StepOutcome => ({
        kind: 'failed',
        error,
        retryable,
        input,
        logs,
      });

      const connector: Connector | undefined = Object.hasOwn(connectors, cfg.connector)
        ? connectors[cfg.connector]
        : undefined;
      if (!connector) return fail(RECORD_COPY.unknownConnector(cfg.connector), false);
      if (!connector.objects.includes(cfg.object)) {
        return fail(RECORD_COPY.unknownObject(connector.label, cfg.object), false);
      }
      if (cfg.op !== 'create' && key.value.trim() === '') return fail(RECORD_COPY.emptyKey, false);

      if (cfg.op !== 'get' && simulatesChanges(context.run, context.event)) {
        const record = parseSampleRecord(cfg.sampleResponse ?? '');
        return {
          kind: 'completed',
          output: { ...output(cfg.op, { found: true, record }), dryRun: true },
          input,
          logs: [
            ...logs,
            { level: 'info', msg: RECORD_COPY.dryRun(connector.label, cfg.op, cfg.object) },
          ],
        };
      }

      let result: ConnectorResult;
      try {
        result = await connectorOperation(
          connector,
          cfg.op,
        )({
          tenant: { orgId: context.run.orgId, workspaceId: context.run.workspaceId },
          object: cfg.object,
          key: cfg.op === 'create' ? '' : key.value,
          fields: cfg.op === 'create' || cfg.op === 'update' ? fields.value : {},
          idempotencyKey: deps.idempotencyKey,
          test: context.run.test,
          now: deps.clock.now(),
          signal: deps.signal,
        });
      } catch (error) {
        if (error instanceof ConnectorError) return fail(error.message, error.retryable);
        deps.logger?.error(
          { err: error, runId: context.run.id, connector: connector.id },
          'record connector failed',
        );
        return fail(RECORD_COPY.unavailable(connector.label), true);
      }

      const out = output(cfg.op, result);
      if (out === null) return fail(RECORD_COPY.notFound(connector.label, cfg.object), false);
      return {
        kind: 'completed',
        output: out,
        input,
        logs: [
          ...logs,
          {
            level: 'info',
            msg: RECORD_COPY.done(connector.label, cfg.op, cfg.object, outcomeWord(cfg.op, result)),
          },
        ],
      };
    },
  };
}
