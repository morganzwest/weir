'use client';

// Live updates for the Contracts pages (D-90, D-119). Contract, flow and API key entries on the
// ledger (versions, grants, deprecation, a flow published or deleted, a key revoked) call
// `onChange`; events call `onCall`, coalesced to one call per second because a busy workspace
// sends many. A stream gap (`stale`) calls both.

import { useEffect, useRef } from 'react';
import { type LiveSignal, useLiveTopic } from '../../../../../components/live/live-provider';

const CALLS_COALESCE_MS = 1_000;
const CHANGE_KINDS = new Set(['contract', 'flow', 'key', 'agent']);

export function useContractLive({
  contractId,
  onChange,
  onCall,
}: {
  /** Only this contract's entries count (other kinds still do). */
  contractId?: string;
  onChange: () => void;
  onCall: () => void;
}) {
  const handlers = useRef({ onChange, onCall });
  handlers.current = { onChange, onCall };
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const callSoon = () => {
    if (timer.current !== null) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      handlers.current.onCall();
    }, CALLS_COALESCE_MS);
  };

  useLiveTopic('ledger', undefined, {
    invalidate: false,
    onSignal: (signal: LiveSignal) => {
      if (signal.kind === 'stale') {
        handlers.current.onChange();
        handlers.current.onCall();
        return;
      }
      if (signal.kind !== 'message') return;
      const { subject } = signal.message;
      if (!CHANGE_KINDS.has(subject.kind)) return;
      if (subject.kind === 'contract' && contractId && subject.id !== contractId) return;
      handlers.current.onChange();
    },
  });
  useLiveTopic('events', undefined, {
    invalidate: false,
    onSignal: (signal: LiveSignal) => {
      if (signal.kind === 'message') callSoon();
    },
  });
}
