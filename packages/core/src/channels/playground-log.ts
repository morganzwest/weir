// The Playground's chat log (SPEC FR-46, prototype agents-pages §2.3, D-124). Pure: the service
// (playground.ts) reads the conversation's guest messages and the correlation's turns, events,
// runs, waiting approval steps and outbound messages; this turns them into the prototype's message
// kinds in time order. Copy is the prototype's, British English, no em dashes. A turn that called
// several tools shows each call in order (D-267).

import type { AgentTurnToolCall } from '@weir/schemas';

import {
  HANDOFF_CONTRACT_NAME,
  JEV_QUESTION_TYPE_LABELS,
  type JevMatch,
  jevMatchLabel,
} from '@weir/schemas';

/** A guest message of the conversation (an event from a `channel` source). */
export interface LogInboundEvent {
  id: string;
  ts: string;
  status: 'accepted' | 'blocked';
  reason: string | null;
  message: string;
  guestName: string | null;
}

/** An agent turn on one of the conversation's events (`agent_turns`, D-123). */
export interface LogTurn {
  id: string;
  eventId: string;
  agentId: string;
  agentName: string;
  status: 'queued' | 'running' | 'completed';
  action: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  /** D-317: with the text the model was given (or the chunk's text now, for older turns). */
  chunks: LogChunk[];
  contractName: string | null;
  callEventId: string | null;
  /** D-267: every tool call of the turn in order; empty for turns before it. */
  toolCalls: readonly AgentTurnToolCall[];
  reason: string | null;
  reply: string | null;
  model: string | null;
  tokens: number;
  costMicroPence: number;
  /** D-256: the rule of a Jev that decided the turn; null or absent for a model-driven agent. */
  rule?: JevMatch | null;
  /** D-272: the reply was being written live when the model failed, so its text was dropped. */
  streamDiscarded?: boolean;
  /** D-317: for the conversation drawer's reply details; absent in older callers. */
  agentVersion?: number | null;
  provider?: string | null;
  tokensIn?: number;
  tokensOut?: number;
  piiMasked?: number;
  /** Live records looked up (D-22), by source name and reference. */
  live?: readonly { sourceName: string | null; ref: string }[];
}

/**
 * A chunk a turn read (D-317). `textFrom` says where `text` came from: `turn` when the turn kept
 * what the model was given, `source` when an older turn did not and the chunk still exists (its
 * text now, which may differ), null when neither is available.
 */
export interface LogChunk {
  title: string;
  score: number;
  chunkId?: string;
  sourceId?: string;
  sourceName?: string | null;
  documentTitle?: string | null;
  text?: string | null;
  textFrom?: 'turn' | 'source' | null;
}

/** An event of the correlation, for the status of contract calls. */
interface LogEvent {
  id: string;
  status: 'accepted' | 'blocked';
  reason: string | null;
}

interface LogRun {
  id: string;
  eventId: string;
  flowName: string;
  status: string;
  error: string | null;
  createdAt: string;
  endedAt: string | null;
}

/** An approval step a run waits on. */
interface LogWaitingApproval {
  runId: string;
  stepName: string;
  startedAt: string;
}

/** A reply a run's message step sent into the conversation. */
interface LogRunMessage {
  id: string;
  runId: string;
  text: string;
  sentAt: string;
}

export interface PlaygroundLogInput {
  inbound: readonly LogInboundEvent[];
  turns: readonly LogTurn[];
  events: readonly LogEvent[];
  runs: readonly LogRun[];
  approvals: readonly LogWaitingApproval[];
  runMessages: readonly LogRunMessage[];
}

export type PlaygroundToolIcon =
  | 'blocked'
  | 'retrieval'
  | 'contract'
  | 'approval'
  | 'failed'
  | 'rule';

/** D-317: one passage a reply read, numbered as in the prompt. */
export interface PlaygroundPassage {
  n: number;
  title: string;
  score: number;
  sourceName: string | null;
  documentTitle: string | null;
  text: string | null;
  textFrom: 'turn' | 'source' | null;
}

/** D-317: what the conversation drawer shows under a reply. */
export interface PlaygroundTurnDetail {
  turnId: string;
  agentId: string;
  agentName: string;
  agentVersion: number | null;
  action: string | null;
  provider: string | null;
  model: string | null;
  tokensIn: number;
  tokensOut: number;
  costMicroPence: number;
  piiMasked: number;
  startedAt: string | null;
  endedAt: string | null;
  /** The turn passed the conversation to the team (D-275). */
  handedOff: boolean;
  passages: PlaygroundPassage[];
  live: { sourceName: string | null; ref: string }[];
}

export type PlaygroundLink =
  | { kind: 'run'; label: string; runId: string }
  | { kind: 'approvals'; label: string };

export type PlaygroundItem =
  | { kind: 'user'; id: string; ts: string; text: string; guestName: string | null }
  | {
      kind: 'bot';
      id: string;
      ts: string;
      text: string;
      agentName: string | null;
      meta: string | null;
      /** D-317: the turn that wrote this reply, if an agent did. */
      turnId?: string;
    }
  | {
      kind: 'tool';
      id: string;
      ts: string;
      icon: PlaygroundToolIcon;
      text: string;
      link: PlaygroundLink | null;
      /** D-317: the turn this item belongs to, if any. */
      turnId?: string;
    };

export interface PlaygroundLog {
  items: PlaygroundItem[];
  /** A turn on the conversation is queued or running: show the typing bubble. */
  typing: boolean;
  /** D-317: every completed turn's details, in time order. */
  turns: PlaygroundTurnDetail[];
}

/** D-272: shown when a reply written live stopped part way (British English, no em dashes). */
export const STREAM_DISCARDED_COPY =
  'The reply stopped part way through, so the text written so far was discarded.';

/** `£0.0042`: micro-pence (D-118) to pounds with four decimals, as the prototype's meta line. */
export function formatTurnCost(costMicroPence: number): string {
  return `£${(costMicroPence / 100_000_000).toFixed(4)}`;
}

const score = (value: number) => value.toFixed(2);

function turnItems(turn: LogTurn, events: ReadonlyMap<string, LogEvent>, runs: readonly LogRun[]) {
  return turnItemsUntagged(turn, events, runs).map((item) =>
    item.kind === 'user' ? item : { ...item, turnId: turn.id },
  );
}

/** D-317: what the drawer shows under a completed turn's reply. */
function turnDetail(turn: LogTurn): PlaygroundTurnDetail {
  return {
    turnId: turn.id,
    agentId: turn.agentId,
    agentName: turn.agentName,
    agentVersion: turn.agentVersion ?? null,
    action: turn.action,
    provider: turn.provider ?? null,
    model: turn.model,
    tokensIn: turn.tokensIn ?? 0,
    tokensOut: turn.tokensOut ?? 0,
    costMicroPence: turn.costMicroPence,
    piiMasked: turn.piiMasked ?? 0,
    startedAt: turn.startedAt,
    endedAt: turn.endedAt,
    handedOff:
      turn.contractName === HANDOFF_CONTRACT_NAME ||
      turn.toolCalls.some((c) => c.contract === HANDOFF_CONTRACT_NAME && c.outcome !== 'blocked'),
    passages: turn.chunks.map((c, i) => ({
      n: i + 1,
      title: c.title,
      score: c.score,
      sourceName: c.sourceName ?? null,
      documentTitle: c.documentTitle ?? null,
      text: c.text ?? null,
      textFrom: c.text ? (c.textFrom ?? 'turn') : null,
    })),
    live: [...(turn.live ?? [])],
  };
}

function turnItemsUntagged(
  turn: LogTurn,
  events: ReadonlyMap<string, LogEvent>,
  runs: readonly LogRun[],
): PlaygroundItem[] {
  const items: PlaygroundItem[] = [];
  if (turn.status !== 'completed' || turn.action === null) return items;
  const at = turn.startedAt ?? turn.createdAt;
  if (turn.chunks.length > 0) {
    items.push({
      kind: 'tool',
      id: `${turn.id}:retrieval`,
      ts: at,
      icon: 'retrieval',
      text: `Retrieved ${turn.chunks.length} ${turn.chunks.length === 1 ? 'chunk' : 'chunks'}: ${turn.chunks
        .map((c) => `${c.title} (${score(c.score)})`)
        .join(', ')}`,
      link: null,
    });
  }
  const end = turn.endedAt ?? at;
  // D-256: a Jev says which rule decided, and a rule that does nothing is not a failure.
  const rule = turn.rule ?? null;
  if (rule) {
    items.push({
      kind: 'tool',
      id: `${turn.id}:rule`,
      ts: at,
      icon: 'rule',
      text: jevRuleText(turn.agentName, rule),
      link: null,
    });
    // D-309: Jev's answers to the questions the turn asked, or that it decided on free checks.
    items.push({
      kind: 'tool',
      id: `${turn.id}:jev`,
      ts: at,
      icon: 'rule',
      text: jevAnswersText(rule, turn),
      link: null,
    });
    if (turn.action === 'skipped') return items;
  }
  // D-267: the calls in order, before what the turn ended with.
  turn.toolCalls.forEach((call, i) => {
    items.push(toolCallItem(turn, call, i, end, events, runs));
  });
  // D-272: the answer was being written live when the model failed, so its text was dropped.
  if (turn.streamDiscarded) {
    items.push({
      kind: 'tool',
      id: `${turn.id}:discarded`,
      ts: end,
      icon: 'failed',
      text: STREAM_DISCARDED_COPY,
      link: null,
    });
  }
  // A turn that produced no answer (D-124, D-190): say why, and mark any reply as the fallback
  // rather than a model answer with "0 tokens".
  if (turn.action === 'failed' || turn.action === 'skipped' || turn.action === 'over_budget') {
    items.push({
      kind: 'tool',
      id: `${turn.id}:failed`,
      ts: end,
      icon: 'failed',
      text: `${turn.agentName} could not reply: ${turn.reason ?? 'no reason was recorded'}`,
      link: null,
    });
    if (turn.reply) {
      items.push({
        kind: 'bot',
        id: `${turn.id}:reply`,
        ts: end,
        text: turn.reply,
        agentName: turn.agentName,
        meta: 'Fallback reply',
      });
    }
    return items;
  }
  const contract = turn.contractName ?? 'a tool that is not a contract';
  if (turn.toolCalls.length > 0) {
    if (turn.action === 'blocked' && turn.contractName === null) {
      items.push({
        kind: 'tool',
        id: `${turn.id}:unknown`,
        ts: end,
        icon: 'blocked',
        text: `Gateway blocked ${contract}: ${turn.reason ?? 'the gateway refused it'}`,
        link: null,
      });
    }
  } else if (turn.action === 'called_contract' && turn.callEventId) {
    const started = runs.filter((r) => r.eventId === turn.callEventId);
    const flows = started.length > 0 ? started.map((r) => r.flowName).join(', ') : 'no flows';
    const first = started[0];
    items.push({
      kind: 'tool',
      id: `${turn.id}:call`,
      ts: end,
      icon: 'contract',
      text: `Called contract ${contract}. Gateway accepted event ${turn.callEventId} and started ${flows}.`,
      link: first ? { kind: 'run', label: 'Watch the run', runId: first.id } : null,
    });
  } else if (turn.action === 'blocked') {
    const call = turn.callEventId ? events.get(turn.callEventId) : undefined;
    const reason = call?.reason ?? turn.reason ?? 'the gateway refused it';
    items.push({
      kind: 'tool',
      id: `${turn.id}:call`,
      ts: end,
      icon: 'blocked',
      text: `Gateway blocked ${contract}: ${reason}`,
      link: null,
    });
  }
  if (turn.reply) {
    items.push({
      kind: 'bot',
      id: `${turn.id}:reply`,
      ts: end,
      text: turn.reply,
      agentName: turn.agentName,
      meta: rule
        ? rule.jev
          ? `${jevMatchLabel(rule)} · ${rule.jev.model} · ${turn.tokens} tokens · ${formatTurnCost(turn.costMicroPence)}`
          : `${jevMatchLabel(rule)} · free checks only`
        : turn.model
          ? `${turn.model} · ${turn.tokens} tokens · ${formatTurnCost(turn.costMicroPence)}`
          : null,
    });
  }
  return items;
}

const percent = (p: number) => `${Math.round(p * 100)}%`;

/**
 * D-309: `Jev (jev-2026-05) answered is_urgent (Yes or no): yes, 82% sure.`, one clause per
 * question; or that the rules decided without asking Jev. Answers carry no personal data.
 */
function jevAnswersText(rule: JevMatch, turn: LogTurn): string {
  if (!rule.jev) return 'Free checks only. Jev was not asked.';
  const answers = Object.entries(rule.jev.answers).map(([name, answer]) => {
    const value =
      answer.type === 'noul'
        ? answer.noul >= 0.5
          ? 'yes'
          : 'no'
        : answer.type === 'choice'
          ? answer.choice
          : String(answer.score);
    return `${name} (${JEV_QUESTION_TYPE_LABELS[answer.type]}): ${value}, ${percent(answer.confidence)} sure`;
  });
  const spent = `${turn.tokens} tokens, ${formatTurnCost(turn.costMicroPence)}`;
  return `Jev (${rule.jev.model}) answered ${answers.join('; ')}. ${spent}.`;
}

/** What a Jev's rules decided, in the prototype's tone (D-256). Rule names are configuration. */
function jevRuleText(agent: string, rule: JevMatch): string {
  const what =
    rule.action === 'reply'
      ? 'replied'
      : rule.action === 'contract'
        ? 'called a contract'
        : 'did nothing';
  if (rule.otherwise) return `No rule matched, so ${agent} used its otherwise rule and ${what}.`;
  if (rule.position === null) return `No rule matched, so ${agent} did nothing.`;
  return `Matched rule ${rule.position}${rule.name ? `, ${rule.name},` : ''} and ${what}.`;
}

/** One tool call of a turn (D-267): a connector tool answered in the turn, or a contract event. */
function toolCallItem(
  turn: LogTurn,
  call: AgentTurnToolCall,
  index: number,
  ts: string,
  events: ReadonlyMap<string, LogEvent>,
  runs: readonly LogRun[],
): PlaygroundItem {
  const id = index === 0 ? `${turn.id}:call` : `${turn.id}:call:${index + 1}`;
  const base = { kind: 'tool' as const, id, ts, link: null };
  if (call.outcome === 'blocked') {
    const reason =
      (call.callEventId ? events.get(call.callEventId)?.reason : undefined) ??
      (index === turn.toolCalls.length - 1 ? turn.reason : null) ??
      'the gateway refused it';
    return { ...base, icon: 'blocked', text: `Gateway blocked ${call.contract}: ${reason}` };
  }
  // D-309: Ask Jev is answered inside the turn (no event, no run).
  if (call.kind === 'jev') {
    return call.outcome === 'failed'
      ? {
          ...base,
          icon: 'failed',
          text: `Asked Jev, but Jev did not answer${call.code ? ` (${call.code})` : ''}.`,
        }
      : { ...base, icon: 'rule', text: 'Asked Jev. Jev answered in the turn.' };
  }
  if (call.kind === 'connector') {
    const took = call.latencyMs === undefined ? '' : ` in ${call.latencyMs} ms`;
    // ADR 0008: interrupted before its result was saved, and not safe to repeat.
    if (call.outcome === 'unknown') {
      return {
        ...base,
        icon: 'failed',
        text: `The call to ${call.contract} was interrupted, so it is not known whether it went through. It was not repeated.`,
      };
    }
    return call.outcome === 'failed'
      ? {
          ...base,
          icon: 'failed',
          text: `Called ${call.contract} through its connection, but the tool failed${call.code ? ` (${call.code})` : ''}.`,
        }
      : {
          ...base,
          icon: 'contract',
          text: `Called ${call.contract} through its connection. The tool answered${took}.`,
        };
  }
  const started = runs.filter((r) => r.eventId === call.callEventId);
  const flows = started.length > 0 ? started.map((r) => r.flowName).join(', ') : 'no flows';
  const first = started[0];
  return {
    ...base,
    icon: 'contract',
    text: `Called contract ${call.contract}. Gateway accepted event ${call.callEventId} and started ${flows}.`,
    link: first ? { kind: 'run', label: 'Watch the run', runId: first.id } : null,
  };
}

/** The log in time order (ties keep the order of the prototype's list). */
export function buildPlaygroundLog(input: PlaygroundLogInput): PlaygroundLog {
  const events = new Map(input.events.map((e) => [e.id, e]));
  const inboundIds = new Set(input.inbound.map((e) => e.id));
  const flowOf = new Map(input.runs.map((r) => [r.id, r.flowName]));
  const items: PlaygroundItem[] = [];

  for (const event of input.inbound) {
    items.push({
      kind: 'user',
      id: event.id,
      ts: event.ts,
      text: event.message,
      guestName: event.guestName,
    });
    if (event.status === 'blocked') {
      items.push({
        kind: 'tool',
        id: `${event.id}:blocked`,
        ts: event.ts,
        icon: 'blocked',
        text: `Gateway blocked the message: ${event.reason ?? 'no reason was recorded'}`,
        link: null,
      });
    }
  }
  const turns = input.turns.filter((t) => inboundIds.has(t.eventId));
  for (const turn of turns) items.push(...turnItems(turn, events, input.runs));

  for (const approval of input.approvals) {
    const flow = flowOf.get(approval.runId) ?? 'A flow';
    items.push({
      kind: 'tool',
      id: `${approval.runId}:approval:${approval.stepName}`,
      ts: approval.startedAt,
      icon: 'approval',
      text: `${flow} is waiting for ${approval.stepName}. Approve or reject it in the approvals inbox to let the run continue.`,
      link: { kind: 'approvals', label: 'Open approvals' },
    });
  }
  for (const run of input.runs) {
    if (run.status !== 'failed') continue;
    items.push({
      kind: 'tool',
      id: `${run.id}:failed`,
      ts: run.endedAt ?? run.createdAt,
      icon: 'failed',
      text: `${run.flowName} failed: ${run.error ?? 'the run stopped'}. You can retry it from the run page.`,
      link: { kind: 'run', label: 'Open', runId: run.id },
    });
  }
  for (const message of input.runMessages) {
    const flow = flowOf.get(message.runId) ?? 'a flow';
    items.push({
      kind: 'bot',
      id: message.id,
      ts: message.sentAt,
      text: message.text || 'Reply sent.',
      agentName: null,
      meta: `Composed by run ${message.runId} (${flow}) after the chain completed`,
    });
  }

  const order = new Map(items.map((item, i) => [item, i]));
  items.sort((a, b) =>
    a.ts === b.ts ? (order.get(a) ?? 0) - (order.get(b) ?? 0) : a.ts < b.ts ? -1 : 1,
  );
  return {
    items,
    typing: turns.some((t) => t.status !== 'completed'),
    turns: turns.filter((t) => t.status === 'completed' && t.action !== null).map(turnDetail),
  };
}
