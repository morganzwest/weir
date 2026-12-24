// Replies written live (SPEC FR-43, FR-45, FR-46, D-272, D-273). An agent turn whose model call
// answers the guest streams the text into the conversation as the provider writes it:
//
// - only calls that offer no tools stream (the plain answer of an agent without contracts and the
//   answer after a tool result), so a turn that calls a tool shows no text before its final answer;
// - only conversations that can show a reply being written stream (web chat and the Playground);
//   HubSpot and every other channel get the one final message, as before;
// - the model writes placeholders when personal data masking is on (FR-45): a placeholder split
//   across deltas is held back until it closes, so a partial placeholder is never shown, and the
//   text released is unmasked inside the tenant;
// - updates are throttled to one per REPLY_STREAM_THROTTLE_MS per turn: the text so far is saved on
//   the turn and the workspace's streams are woken with the turn ID only (D-273);
// - a failure part way marks the partial text discarded before the caller decides what to send
//   (the existing fallback copy, a retry or the fallback model); the final conversation message
//   replaces a finished stream when the turn settles.
//
// Live updates are best effort: a write that fails stops the live updates of that call (logged
// with the turn ID only), never the turn. Text never reaches logs or spans.

import { type AgentTurnId, agentTurns, type OrgId, type TenantCtx, withTenant } from '@weir/db';
import type { CompletionRequest } from '@weir/providers';
import {
  AGENT_TURN_LIMITS,
  conversationChannel,
  type ProviderId,
  REPLY_STREAM_THROTTLE_MS,
  replyWake,
  workspaceChannel,
} from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Clock } from '../types';
import type { PiiMasker } from './pii-mask';
import { callModel, type ModelCallDeps, type ModelCallResult } from './runtime';

/**
 * The end of a text that may still become a placeholder (`[guestName.first]`, `[email#2]`): an
 * opening bracket followed only by characters a placeholder can hold. Longer than any placeholder
 * the masker writes (keys are at most 60 characters), so a stray `[` is released once it is clear.
 */
const OPEN_PLACEHOLDER = /\[[\p{L}\p{N}._#-]{0,100}$/u;

/** Unmasks a streamed reply piece by piece, never releasing part of a placeholder. */
export interface StreamUnmasker {
  /** Takes the next piece the model wrote; returns the unmasked text that is safe to show. */
  push(delta: string): string;
  /** The model finished: returns whatever was held back, unmasked. */
  end(): string;
}

export function createStreamUnmasker(masker: Pick<PiiMasker, 'unmask'>): StreamUnmasker {
  let held = '';
  return {
    push(delta) {
      held += delta;
      const open = OPEN_PLACEHOLDER.exec(held);
      const cut = open ? open.index : held.length;
      const ready = held.slice(0, cut);
      held = held.slice(cut);
      // A cut never splits a placeholder, so unmasking each piece equals unmasking the whole.
      return ready ? masker.unmask(ready) : '';
    },
    end() {
      const rest = held;
      held = '';
      return rest ? masker.unmask(rest) : '';
    },
  };
}

/** Where a reply being written goes: the turn row and the workspace's live streams. */
export interface ReplyStreamSink {
  /** Saves the text written so far and wakes the conversation's viewers. */
  write(text: string): Promise<void>;
  /** Marks the partial text discarded (and drops it) and wakes the viewers. */
  discard(): Promise<void>;
}

/** Cancels a scheduled call. */
type Cancel = () => void;

export interface ReplyStreamOptions {
  sink: ReplyStreamSink;
  clock: Clock;
  /** Least time between two writes. Default REPLY_STREAM_THROTTLE_MS. */
  throttleMs?: number;
  /** Schedules the trailing write of a burst. Default setTimeout. */
  schedule?: (run: () => void, ms: number) => Cancel;
  /** A write or discard failed: live updates of this call stop, the turn goes on. */
  onError?: (error: unknown) => void;
}

export interface ReplyStream {
  /** The next piece of the reply as the model wrote it (masked). */
  push(delta: string): void;
  /** The model finished: writes the whole reply once more and waits for writes in flight. */
  finish(): Promise<void>;
  /** The model failed part way: waits for writes in flight, then discards what was shown. */
  discard(): Promise<void>;
}

const defaultSchedule = (run: () => void, ms: number): Cancel => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

/** A throttled live reply (D-272, D-273). Writes run one at a time, newest text wins. */
export function createReplyStream(
  masker: Pick<PiiMasker, 'unmask'>,
  options: ReplyStreamOptions,
): ReplyStream {
  const unmasker = createStreamUnmasker(masker);
  const throttleMs = options.throttleMs ?? REPLY_STREAM_THROTTLE_MS;
  const schedule = options.schedule ?? defaultSchedule;
  let text = '';
  let written = '';
  let lastWriteAt = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<void> | null = null;
  let cancel: Cancel | null = null;
  let failed = false;
  let closed = false;

  const visible = () => {
    const shown = text.trimStart();
    return shown.length > AGENT_TURN_LIMITS.replyChars
      ? shown.slice(0, AGENT_TURN_LIMITS.replyChars)
      : shown;
  };

  const fail = (error: unknown) => {
    failed = true;
    options.onError?.(error);
  };

  const write = (snapshot: string) => {
    written = snapshot;
    lastWriteAt = options.clock.now().getTime();
    const current: Promise<void> = options.sink.write(snapshot).then(
      () => {
        if (inFlight === current) inFlight = null;
        // Text that arrived while writing goes out after the throttle.
        if (!closed) plan();
      },
      (error: unknown) => {
        if (inFlight === current) inFlight = null;
        fail(error);
      },
    );
    inFlight = current;
  };

  const flush = () => {
    cancel = null;
    if (closed || failed || inFlight) return;
    const snapshot = visible();
    if (snapshot === '' || snapshot === written) return;
    write(snapshot);
  };

  const plan = () => {
    if (cancel || inFlight || failed) return;
    const snapshot = visible();
    if (snapshot === '' || snapshot === written) return;
    const wait = lastWriteAt + throttleMs - options.clock.now().getTime();
    if (wait <= 0) flush();
    else cancel = schedule(flush, wait);
  };

  const stop = async () => {
    closed = true;
    cancel?.();
    cancel = null;
    if (inFlight) await inFlight;
  };

  return {
    push(delta) {
      if (closed || delta === '') return;
      text += unmasker.push(delta);
      plan();
    },
    async finish() {
      if (closed) return;
      text += unmasker.end();
      await stop();
      const snapshot = visible();
      if (failed || snapshot === '' || snapshot === written) return;
      written = snapshot;
      await options.sink.write(snapshot).catch(fail);
    },
    async discard() {
      if (closed) return;
      await stop();
      // Nothing was shown: nothing to take back.
      if (written === '' || failed) return;
      await options.sink.discard().catch(fail);
    },
  };
}

/** Channels whose conversations can show a reply being written (D-272). */
const STREAMING_CHANNELS: ReadonlySet<string> = new Set(['webchat']);

/** True when the conversation's channel shows replies as they are written. */
export function conversationStreams(conversationId: string | null): conversationId is string {
  return conversationId !== null && STREAMING_CHANNELS.has(conversationChannel(conversationId));
}

/**
 * Saves a turn's reply as it is written and wakes the workspace's streams with its ID (D-273).
 * Writes only while the turn runs undecided, so a late write never outlives the decision.
 */
export function turnReplySink(
  tenant: TenantCtx,
  turnId: string,
  workspaceId: string,
): ReplyStreamSink {
  const wake = sql`select pg_notify(${workspaceChannel(workspaceId)}, ${replyWake(turnId)})`;
  const undecided = and(
    eq(agentTurns.id, turnId as AgentTurnId),
    eq(agentTurns.status, 'running'),
    isNull(agentTurns.action),
  );
  return {
    write: (text) =>
      withTenant(tenant, async (tx) => {
        const updated = await tx
          .update(agentTurns)
          .set({ streamText: text, streamState: 'writing' })
          .where(undecided)
          .returning({ id: agentTurns.id });
        if (updated.length > 0) await tx.execute(wake);
      }),
    discard: () =>
      withTenant(tenant, async (tx) => {
        const updated = await tx
          .update(agentTurns)
          .set({ streamText: null, streamState: 'discarded' })
          .where(and(undecided, eq(agentTurns.streamState, 'writing')))
          .returning({ id: agentTurns.id });
        if (updated.length > 0) await tx.execute(wake);
      }),
  };
}

/** Where a turn's reply could be written live. */
export interface LiveReply {
  tenant: TenantCtx;
  turnId: string;
  workspaceId: string;
  conversationId: string | null;
  masker: Pick<PiiMasker, 'unmask'>;
}

export interface ReplyCallDeps extends ModelCallDeps {
  clock: Clock;
  logger?: Logger;
  /** Tests replace the turn row writer. Default turnReplySink. */
  replySink?: (live: LiveReply) => ReplyStreamSink;
}

/**
 * D-272: a model call whose text is the guest's reply: the plain answer and the answer after a
 * tool result. With `live` given, a call that offers no tools and asks for no JSON, in a
 * conversation that can show it, streams its text into the conversation as it is written;
 * otherwise (and for providers without streaming) it is the plain call. A failure part way
 * discards the partial text, then throws as the plain call would, so the caller's retry, fallback
 * model or fallback copy decide what the guest finally gets.
 */
export async function callReplyModel(
  target: { provider: ProviderId; model: string },
  request: Omit<CompletionRequest, 'model'>,
  orgId: OrgId,
  deps: ReplyCallDeps,
  live: LiveReply | null,
): Promise<ModelCallResult> {
  const streams =
    live !== null &&
    conversationStreams(live.conversationId) &&
    (request.tools?.length ?? 0) === 0 &&
    request.responseSchema === undefined;
  if (!streams || !live) return callModel(target, request, orgId, deps);
  const sink = deps.replySink?.(live) ?? turnReplySink(live.tenant, live.turnId, live.workspaceId);
  let warned = false;
  const stream = createReplyStream(live.masker, {
    sink,
    clock: deps.clock,
    onError: (error) => {
      if (warned) return;
      warned = true;
      deps.logger?.warn(
        {
          turnId: live.turnId,
          code: error instanceof Error ? error.name : 'unknown',
        },
        'agent reply could not be shown live',
      );
    },
  });
  try {
    const result = await callModel(target, request, orgId, deps, {
      onText: (delta) => stream.push(delta),
    });
    await stream.finish();
    return result;
  } catch (error) {
    await stream.discard();
    throw error;
  }
}
