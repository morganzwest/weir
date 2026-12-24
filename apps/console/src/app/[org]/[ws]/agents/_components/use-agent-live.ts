'use client';

// Live updates for the Agents pages (D-90, D-120). Agent, contract, flow and provider entries on
// the ledger (an agent created, saved, paused or deleted; a grant from the contract side; a flow
// that uses it; a provider disconnected) and agent turns call `onChange`, coalesced to one call
// per second. A stream gap (`stale`) calls it too. See `isAgentChange`.

import { useEffect, useRef } from 'react';
import { type LiveSignal, useLiveTopic } from '../../../../../components/live/live-provider';
import { isAgentChange } from './agent-live-signal';

const COALESCE_MS = 1_000;

export function useAgentLive(onChange: () => void) {
  const handler = useRef(onChange);
  handler.current = onChange;
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const soon = () => {
    if (timer.current !== null) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      handler.current();
    }, COALESCE_MS);
  };

  useLiveTopic('ledger', undefined, {
    invalidate: false,
    onSignal: (signal: LiveSignal) => {
      if (isAgentChange(signal)) soon();
    },
  });
}
