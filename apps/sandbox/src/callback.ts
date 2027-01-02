// Host side of `weir.fetch(connectionId, req)` (SPEC §7.5, SEC-05). The isolate hands over the
// connection ID and the request as JSON; this module checks them against the step's capability and
// posts them to the engine's callback URL with the capability token. Nothing else in the sandbox
// can make a network request on behalf of code.
//
// Errors thrown here reject the promise inside the isolate, so their messages are written for the
// person who wrote the code step. They never include the token or the callback URL.

import {
  SANDBOX_FETCH_MAX_CALLS,
  SANDBOX_FETCH_RESPONSE_MAX_BYTES,
  SANDBOX_SIMULATED_BODY_MAX_CHARS,
  type SandboxCallbackRequest,
  type SandboxCapability,
  type SandboxSimulatedRequest,
  sandboxFetchRequestSchema,
  sandboxFetchResponseSchema,
} from '@weir/schemas';
import { shorten } from './shorten';

/** What the isolate calls: request JSON in, response JSON out. */
export type FetchBridge = (connectionId: unknown, requestJson: unknown) => Promise<string>;

export type FetchBridgeOptions = {
  capability: SandboxCapability | undefined;
  /** Aborted when the execution ends (time limit, memory limit or completion). */
  signal: AbortSignal;
  /** Extra headers for the callback, such as `traceparent`. */
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  /** Told about each call the engine simulated instead of sending (ADR 0009). */
  onSimulated?: (request: SandboxSimulatedRequest) => void;
};

class WeirFetchError extends Error {
  override readonly name = 'WeirFetchError';
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new WeirFetchError(
        `weir.fetch response is larger than ${maxBytes / 1024} KB. Ask the service for less data.`,
      );
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function refusalDetail(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && 'detail' in parsed) {
      const { detail } = parsed as { detail: unknown };
      if (typeof detail === 'string' && detail.length > 0) return detail.slice(0, 500);
    }
  } catch {
    // Not problem details; fall through to the generic message.
  }
  return 'The engine refused the call.';
}

/** What the run page shows of a simulated call: header names only, and long bodies cut. */
function simulatedRequest({
  connectionId,
  request,
}: SandboxCallbackRequest): SandboxSimulatedRequest {
  const json = request.body === undefined ? '' : JSON.stringify(request.body);
  const body =
    json.length > SANDBOX_SIMULATED_BODY_MAX_CHARS
      ? `${shorten(json, SANDBOX_SIMULATED_BODY_MAX_CHARS)}…`
      : request.body;
  return {
    connectionId,
    method: request.method,
    path: request.path,
    ...(request.query ? { query: request.query } : {}),
    headers: Object.keys(request.headers ?? {}),
    ...(body === undefined ? {} : { body }),
  };
}

/** Builds the `weir.fetch` bridge for one execution. */
export function createFetchBridge(options: FetchBridgeOptions): FetchBridge {
  const { capability, signal } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  let calls = 0;

  return async (connectionId, requestJson) => {
    if (!capability) {
      throw new WeirFetchError(
        'weir.fetch is not available: this step has no connections. Add a connection to the step first.',
      );
    }
    if (typeof connectionId !== 'string' || connectionId.length === 0) {
      throw new TypeError('weir.fetch needs a connection ID as its first argument.');
    }
    if (!capability.connectionIds.includes(connectionId)) {
      throw new WeirFetchError(
        `Connection ${connectionId.slice(0, 100)} is not allowed for this step.`,
      );
    }
    calls += 1;
    if (calls > SANDBOX_FETCH_MAX_CALLS) {
      throw new WeirFetchError(
        `weir.fetch can be called at most ${SANDBOX_FETCH_MAX_CALLS} times per step.`,
      );
    }
    let raw: unknown;
    try {
      raw = typeof requestJson === 'string' ? JSON.parse(requestJson) : undefined;
    } catch {
      raw = undefined;
    }
    const parsed = sandboxFetchRequestSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      throw new TypeError(`Invalid weir.fetch request. ${where}${issue?.message ?? ''}`.trim());
    }
    if (signal.aborted) throw new WeirFetchError('weir.fetch was cancelled.');

    const body: SandboxCallbackRequest = { connectionId, request: parsed.data };
    let response: Response;
    try {
      response = await fetchImpl(capability.callbackUrl, {
        method: 'POST',
        headers: {
          ...options.headers,
          authorization: `Bearer ${capability.token}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal,
      });
    } catch {
      throw new WeirFetchError(
        signal.aborted
          ? 'weir.fetch was cancelled because the step ended.'
          : 'weir.fetch could not reach the engine. Try again later.',
      );
    }
    const text = await readCapped(response, SANDBOX_FETCH_RESPONSE_MAX_BYTES);
    if (response.status !== 200) {
      throw new WeirFetchError(`weir.fetch was refused: ${refusalDetail(text)}`);
    }
    let result: unknown;
    try {
      result = JSON.parse(text);
    } catch {
      result = undefined;
    }
    const checked = sandboxFetchResponseSchema.safeParse(result);
    if (!checked.success) {
      throw new WeirFetchError('weir.fetch got an unreadable answer from the engine.');
    }
    if (checked.data.simulated) options.onSimulated?.(simulatedRequest(body));
    return JSON.stringify(checked.data);
  };
}
