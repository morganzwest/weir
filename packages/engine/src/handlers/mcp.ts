// MCP step (T7.10, outbound MCP connectors): calls a tool of a connected MCP server through its
// connector contract. Arguments are rendered from templates and typed by the tool's input schema;
// the side-effect key `runId:nodeId:firstAttempt` goes with the call (`_meta` and
// `Idempotency-Key`), so a server that honours it applies a repeated attempt once. Test runs call read-only tools
// only (FR-67: no side effects in other systems). Logs name the contract, the connection and the
// latency: never argument values or the result.
//
// Tool policies (D-223 to D-227) apply inside ConnectorTools.call: locked arguments win over the
// step's, the output is the result redacted for everyone, a cached answer is logged as such, and
// a spent call limit fails the step retryably ("Call limit reached for <contract>"). The handler
// itself still writes nothing (golden rule 4, D-227).

import { isMcpError, isRepeatSafe } from '@weir/mcp-client';
import { renderTemplateRecord, STEP_CONFLICT_COPY, type TemplateWarning } from '@weir/schemas';
import {
  CONNECTOR_CALL_TIMEOUT_MS,
  CONNECTOR_TOOL_COPY,
  ConnectorToolError,
  type ConnectorTools,
} from '../connectors/mcp-tools';
import type { StepHandlerEntry, StepLogInput, StepOutcome } from '../types';

const MCP_STEP_COPY = {
  dryRun: (contract: string) =>
    `Test run: ${contract} was not called, because it can change data in another system`,
  called: (contract: string, connection: string, ms: number) =>
    `${contract} on ${connection} answered in ${ms} ms`,
  failed: (contract: string, connection: string) => `${contract} on ${connection} failed`,
  cached: (contract: string) => `${contract} answered from the cache: the server was not called`,
  redacted: (count: number) =>
    count === 1
      ? '1 value redacted by the tool policy'
      : `${count} values redacted by the tool policy`,
  locked: (names: readonly string[]) =>
    `Locked arguments used: ${names.slice(0, 10).join(', ')}${names.length > 10 ? ', …' : ''}`,
} as const;

const warningLogs = (warnings: readonly TemplateWarning[]): StepLogInput[] =>
  warnings.map((w) => ({ level: 'warn', msg: w.message }));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function propertyType(schema: unknown, name: string): string | undefined {
  if (!isRecord(schema) || !isRecord(schema.properties)) return undefined;
  const property = schema.properties[name];
  if (!isRecord(property)) return undefined;
  const { type } = property;
  if (typeof type === 'string') return type;
  if (Array.isArray(type)) return type.find((t) => typeof t === 'string' && t !== 'null');
  return undefined;
}

/** Text that is JSON of the kind asked for (D-221): a list for `array`, an object for `object`. */
function parsedJson(text: string, type: 'array' | 'object'): unknown {
  if (!text.startsWith(type === 'array' ? '[' : '{')) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return (type === 'array' ? Array.isArray(value) : isRecord(value)) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Rendered values typed for the tool: text that is a number, a yes/no, or a JSON list or object
 * becomes one where the input schema asks for it, and empty optional arguments are left out.
 */
export function typedArguments(
  rendered: Readonly<Record<string, unknown>>,
  inputSchema: unknown,
): Record<string, unknown> {
  const required = new Set(
    isRecord(inputSchema) && Array.isArray(inputSchema.required) ? inputSchema.required : [],
  );
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(rendered)) {
    if ((value === '' || value === undefined || value === null) && !required.has(name)) continue;
    const type = propertyType(inputSchema, name);
    if (typeof value === 'string') {
      const text = value.trim();
      if (
        (type === 'number' || type === 'integer') &&
        text !== '' &&
        Number.isFinite(Number(text))
      ) {
        out[name] = Number(text);
        continue;
      }
      if (type === 'boolean' && (text === 'true' || text === 'false')) {
        out[name] = text === 'true';
        continue;
      }
      if (type === 'array' || type === 'object') {
        const parsed = parsedJson(text, type);
        if (parsed !== undefined) {
          out[name] = parsed;
          continue;
        }
      }
    }
    Object.defineProperty(out, name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

export interface McpHandlerDeps {
  tools: ConnectorTools;
}

/** The mcp step handler (CONVENTIONS §7: no database writes). */
export function createMcpHandler(deps: McpHandlerDeps): StepHandlerEntry<'mcp'> {
  return {
    timeoutMs: () => CONNECTOR_CALL_TIMEOUT_MS + 5_000,
    async run(node, context, stepDeps): Promise<StepOutcome> {
      const { cfg } = node;
      const rendered = renderTemplateRecord(cfg.args ?? {}, context.template);
      const args = typedArguments(rendered.value, cfg.inputSchema);
      const logs = warningLogs(rendered.warnings);
      const input = { contract: cfg.contract, args };
      const fail = (
        error: string,
        retryable: boolean,
        extra: StepLogInput[] = [],
      ): StepOutcome => ({
        kind: 'failed',
        error,
        retryable,
        input,
        logs: [...logs, ...extra],
      });

      let tool: Awaited<ReturnType<ConnectorTools['resolve']>>;
      try {
        tool = await deps.tools.resolve(
          { orgId: context.run.orgId, workspaceId: context.run.workspaceId },
          cfg.contract,
        );
      } catch (error) {
        if (error instanceof ConnectorToolError) return fail(error.message, error.retryable);
        throw error;
      }
      if (!tool) return fail(CONNECTOR_TOOL_COPY.notEnabled(cfg.contract), false);
      const target = { ...input, connection: tool.connectionName, tool: tool.tool };
      const locked = Object.keys(tool.policy.locks);
      if (locked.length > 0) logs.push({ level: 'info', msg: MCP_STEP_COPY.locked(locked) });

      if (context.run.test && tool.annotations.readOnlyHint !== true) {
        return {
          kind: 'completed',
          output: { dryRun: true, contract: cfg.contract },
          input: target,
          logs: [...logs, { level: 'info', msg: MCP_STEP_COPY.dryRun(cfg.contract) }],
        };
      }

      const started = performance.now();
      try {
        const result = await deps.tools.call(tool, args, {
          idempotencyKey: stepDeps.idempotencyKey,
          signal: stepDeps.signal,
          now: () => stepDeps.clock.now().getTime(),
        });
        const ms = Math.round(performance.now() - started);
        const done: StepLogInput[] = result.cached
          ? [{ level: 'info', msg: MCP_STEP_COPY.cached(cfg.contract) }]
          : [{ level: 'info', msg: MCP_STEP_COPY.called(cfg.contract, tool.connectionName, ms) }];
        if (result.redaction && result.redaction.count > 0) {
          done.push({ level: 'info', msg: MCP_STEP_COPY.redacted(result.redaction.count) });
        }
        return {
          kind: 'completed',
          output: result.output,
          input: target,
          logs: [...logs, ...done],
        };
      } catch (error) {
        // D-227: a spent call limit fails the attempt retryably; the next attempt may find a token.
        if (error instanceof ConnectorToolError) {
          return {
            kind: 'failed',
            error: error.message,
            retryable: error.retryable,
            input: target,
            logs: [...logs, { level: 'warn', msg: error.message }],
          };
        }
        if (!isMcpError(error)) throw error;
        // ADR 0007: the service may still be working on an earlier call with the same key.
        const conflict =
          error.status === 409 &&
          stepDeps.earlierMaybeApplied === true &&
          isRepeatSafe(tool.annotations);
        return {
          kind: 'failed',
          error: conflict ? STEP_CONFLICT_COPY : error.message,
          retryable: error.retryable || conflict,
          maybeApplied: error.maybeApplied,
          input: target,
          logs: [
            ...logs,
            { level: 'warn', msg: MCP_STEP_COPY.failed(cfg.contract, tool.connectionName) },
          ],
        };
      }
    },
  };
}
