// POST /[org]/[ws]/ledger/verify: Verify integrity (T1.9, FR-92, D-76, D-92). Streams NDJSON:
// `progress` lines after each batch, then one `result` (recorded as `ledger.verified`) or `error`
// line. Closing the request stops verification between batches and records nothing.

import { verifyLedgerIntegrity } from '@weir/core';
import { Conflict, type LedgerVerifyMessage } from '@weir/schemas';
import {
  assertSameOrigin,
  problemBody,
  problemResponse,
  routeTenant,
} from '../../../../../server/route-tenant';

export async function POST(
  request: Request,
  { params }: RouteContext<'/[org]/[ws]/ledger/verify'>,
) {
  let ctx: Awaited<ReturnType<typeof routeTenant>>;
  try {
    assertSameOrigin(request);
    ctx = await routeTenant(params);
  } catch (error) {
    return problemResponse(error);
  }

  const encoder = new TextEncoder();
  const abort = new AbortController();
  const stop = () => abort.abort(new Error('The client closed the verification.'));
  request.signal.addEventListener('abort', stop, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (message: LedgerVerifyMessage) => {
        if (!abort.signal.aborted)
          controller.enqueue(encoder.encode(`${JSON.stringify(message)}\n`));
      };
      try {
        const { recorded, ...result } = await verifyLedgerIntegrity(
          { tenant: ctx.tenant, role: ctx.role },
          ctx.workspace.id,
          {
            signal: abort.signal,
            onProgress: ({ checked, total }) => send({ kind: 'progress', checked, total }),
          },
        );
        send({
          kind: 'result',
          result,
          recordedSeq: recorded?.seq ?? null,
          checkedAt: recorded?.ts ?? new Date().toISOString(),
        });
      } catch (error) {
        if (!abort.signal.aborted) {
          send({
            kind: 'error',
            title:
              error instanceof Conflict
                ? 'Verification already running'
                : 'Verification could not finish',
            detail: problemBody(error).detail,
          });
        }
      } finally {
        request.signal.removeEventListener('abort', stop);
        try {
          controller.close();
        } catch {
          // Already closed by a cancelled request.
        }
      }
    },
    cancel() {
      stop();
    },
  });

  return new Response(stream, {
    headers: {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
    },
  });
}
