// Which live signals can change what the Agents pages show (D-90, D-120): agent, contract, flow,
// provider, run, knowledge and voice (D-230) entries on the ledger, agent turns and fallbacks (`agent.turn` and
// `agent.fallback` have a `turn` subject and change Activity and usage), and stream gaps. A ledger
// message carries no agent ID, so turns of every agent count; the caller coalesces them.

import type { LiveSignal } from '../../../../../components/live/live-provider';

const CHANGE_KINDS = new Set([
  'agent',
  'contract',
  'flow',
  'provider',
  'run',
  'knowledge',
  'turn',
  'voice',
]);

export function isAgentChange(signal: LiveSignal): boolean {
  if (signal.kind === 'stale') return true;
  if (signal.kind !== 'message') return false;
  return CHANGE_KINDS.has(signal.message.subject.kind);
}
