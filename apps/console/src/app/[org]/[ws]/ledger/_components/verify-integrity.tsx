'use client';

// Verify integrity (T1.9, FR-92, prototype gov-pages.md §1.3): the action's state and the result
// slot under the page header. The route streams progress per batch; the result is recorded as
// `ledger.verified` by the server, so it also appears in the list through the live stream.

import type { LedgerVerification } from '@weir/schemas';
import { Alert, AlertDescription, AlertTitle, Button, HashText, Progress } from '@weir/ui';
import { LoaderCircle, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { verifyResultCopy } from '../../../../../lib/ledger-ui';
import { LedgerRequestError, streamVerification } from './ledger-client';

export type VerifyState =
  | { status: 'idle' }
  | { status: 'running'; checked: number; total: number }
  | { status: 'done'; result: LedgerVerification; checkedAt: string }
  | { status: 'error'; title: string; detail: string };

/** Runs a verification against `base` and tracks its state. `onFinished` runs after a result. */
export function useVerifyIntegrity(base: string, onFinished: () => void) {
  const [state, setState] = useState<VerifyState>({ status: 'idle' });
  const controller = useRef<AbortController | null>(null);
  const finished = useRef(onFinished);
  finished.current = onFinished;

  useEffect(() => () => controller.current?.abort(), []);

  const start = useCallback(async () => {
    if (controller.current) return;
    const abort = new AbortController();
    controller.current = abort;
    setState({ status: 'running', checked: 0, total: 0 });
    let ended = false;
    try {
      await streamVerification(
        base,
        (message) => {
          if (message.kind === 'progress') {
            setState({ status: 'running', checked: message.checked, total: message.total });
          } else if (message.kind === 'result') {
            ended = true;
            setState({ status: 'done', result: message.result, checkedAt: message.checkedAt });
          } else {
            ended = true;
            setState({ status: 'error', title: message.title, detail: message.detail });
          }
        },
        abort.signal,
      );
      if (!ended) throw new Error('The verification ended early.');
    } catch (error) {
      if (abort.signal.aborted) return;
      setState({
        status: 'error',
        title: 'Verification could not finish',
        detail:
          error instanceof LedgerRequestError
            ? error.detail
            : 'The connection was interrupted. Try again.',
      });
    } finally {
      controller.current = null;
      if (!abort.signal.aborted) finished.current();
    }
  }, [base]);

  const dismiss = useCallback(() => setState({ status: 'idle' }), []);
  return { state, start, dismiss };
}

export function VerifyResultSlot({
  state,
  timeZone,
  onDismiss,
  onOpenEntry,
}: {
  state: VerifyState;
  timeZone: string;
  onDismiss: () => void;
  onOpenEntry: (seq: number) => void;
}) {
  if (state.status === 'idle') return null;

  if (state.status === 'running') {
    const percent = state.total > 0 ? (state.checked / state.total) * 100 : null;
    return (
      <Alert variant="info" role="status" className="mb-4" data-testid="ledger-verify-result">
        <LoaderCircle aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
        <AlertTitle>Verifying the chain…</AlertTitle>
        <AlertDescription>
          <Progress
            value={percent}
            aria-label="Verification progress"
            className="mt-2 bg-info/15"
          />
        </AlertDescription>
      </Alert>
    );
  }

  if (state.status === 'error') {
    return (
      <Alert variant="danger" className="mb-4 pr-12" data-testid="ledger-verify-result">
        <ShieldAlert aria-hidden="true" />
        <AlertTitle>{state.title}</AlertTitle>
        <AlertDescription>{state.detail}</AlertDescription>
        <DismissButton onDismiss={onDismiss} />
      </Alert>
    );
  }

  const { result, checkedAt } = state;
  const copy = verifyResultCopy(result, checkedAt, timeZone);
  if (copy.tone === 'danger') {
    const seq = result.firstBreak?.seq;
    return (
      <Alert variant="danger" className="mb-4" data-testid="ledger-verify-result">
        <ShieldAlert aria-hidden="true" />
        <AlertTitle>{copy.title}</AlertTitle>
        <AlertDescription>
          <p>{copy.detail}</p>
          {seq !== undefined && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="mt-2 text-foreground"
              onClick={() => onOpenEntry(seq)}
            >
              View entry #{seq}
            </Button>
          )}
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <Alert variant="success" className="mb-4 pr-12" data-testid="ledger-verify-result">
      <ShieldCheck aria-hidden="true" />
      <AlertTitle>{copy.title}</AlertTitle>
      <AlertDescription>
        <p>
          {result.head && result.anchor && (
            <>
              Head <HashText value={result.head} chars={12} className="text-inherit" />, anchored at{' '}
              <HashText value={result.anchor} chars={12} className="text-inherit" />.{' '}
            </>
          )}
          {copy.detail}
        </p>
      </AlertDescription>
      <DismissButton onDismiss={onDismiss} />
    </Alert>
  );
}

function DismissButton({ onDismiss }: { onDismiss: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label="Dismiss"
      title="Dismiss"
      onClick={onDismiss}
      className="absolute top-2.5 right-2.5 text-inherit hover:bg-black/5 dark:hover:bg-white/10"
    >
      <X aria-hidden="true" />
    </Button>
  );
}
