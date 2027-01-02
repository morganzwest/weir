// What a test run does to other systems (SPEC FR-67, ADR 0009). Each test run either simulates
// changes (the default) or is run for real. The choice travels as `meta.testEffects` on the trigger
// event, and only the explicit value `real` sends changes: an event without it is simulated, so a
// path that forgets to pass the choice on is safe. The engine, the test run dialog, the setup guide
// and the run page all read this file, so the copy and the behaviour stay together.

import type { NodeType } from './flow-graph';

export const TEST_EFFECTS = ['simulate', 'real'] as const;
export type TestEffects = (typeof TEST_EFFECTS)[number];

/** Longest sample response a step keeps for simulated test runs. */
export const SAMPLE_RESPONSE_MAX = 20_000;

/** HTTP methods that only read: a simulated test run still sends these. */
const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

/** Whether a request with this method may change something at the service. */
export function methodChangesData(method: string): boolean {
  return !READ_METHODS.has(method.toUpperCase());
}

/** True when the run must not send changes: a test run whose trigger event does not say `real`. */
export function simulatesChanges(
  run: { test: boolean },
  event: { meta: { testEffects?: 'real' | undefined } },
): boolean {
  return run.test && event.meta.testEffects !== 'real';
}

/** Steps whose output says `dryRun: true` when the engine did not carry them out in a test run. */
const DRY_RUN_TYPES: ReadonlySet<NodeType> = new Set([
  'http',
  'record',
  'emit',
  'mcp',
  'handoff',
] satisfies NodeType[]);

const field = (value: unknown, name: string): unknown =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[name]
    : undefined;

/**
 * Whether a step of a test run was simulated, in whole or (code steps) for some of its calls. A code
 * step's output belongs to its author, so only the engine's own input record counts there.
 */
export function isSimulatedStep(step: {
  type: NodeType;
  input: unknown;
  output: unknown;
}): boolean {
  if (step.type === 'code') {
    const requests = field(step.input, 'simulatedRequests');
    return Array.isArray(requests) && requests.length > 0;
  }
  return DRY_RUN_TYPES.has(step.type) && field(step.output, 'dryRun') === true;
}

/** Copy for the choice, shared by every place that explains test runs. */
export const TEST_RUN_COPY = {
  legend: 'Changes to other systems',
  simulate: 'Simulate changes',
  simulateBody:
    'HTTP, record and code steps can read from your systems. Changes are not sent, and the run shows what would have been sent.',
  real: 'Run for real',
  realBody:
    'HTTP, record and code steps change real systems, also in other live flows that start on the same event.',
  /** True whatever the choice: see the message, emit, mcp and handoff step handlers. */
  neverSent:
    'Messages, emitted events and hand-offs are never sent in a test run, and connector tools that change data are never called.',
  summary: 'Test runs simulate changes to other systems unless you choose “Run for real”.',
  simulated: 'Simulated',
} as const;
