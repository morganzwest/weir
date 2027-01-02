// How the engine calls a workspace connection on behalf of a code step's `weir.fetch`
// (SPEC §7.5, D-100, D-108). The capability callback server checks the token, the live attempt and
// the step's grant, then hands the call to a `ConnectionFetcher`. The fetcher owns everything that
// depends on the connection itself: loading it in the tenant, decrypting its credentials (vault),
// resolving `request.path` against the connection's base URL, forwarding `idempotencyKey`, and
// turning the service's answer into `{ status, headers, body }`. T2.5 provides the real one
// (stored connections with encrypted credentials); until then the engine refuses every call.

import type { TenantCtx } from '@weir/db';
import type { SandboxFetchRequest, SandboxFetchResponse } from '@weir/schemas';

/** One `weir.fetch` call the engine has authorised. */
export interface ConnectionCall {
  /** The run's tenant, as the engine actor (read connections with `withTenant(tenant, …)`). */
  tenant: TenantCtx;
  runId: string;
  nodeId: string;
  attempt: number;
  connectionId: string;
  request: SandboxFetchRequest;
  /** ADR 0009: check the call, but do not send it when its method changes something. */
  simulate: boolean;
  /**
   * `runId:nodeId:firstAttempt:<request hash>`: the same for the same request in an automatic
   * retry, distinct for different requests. Forward it to the service (for example as an
   * `Idempotency-Key` header) unless the code set its own.
   */
  idempotencyKey: string;
  /** Aborted when the callback request is closed or runs out of time. */
  signal: AbortSignal;
}

/** Why the engine could not make the call; becomes problem details for the code. */
export type ConnectionCallFailure = 'not_found' | 'unavailable' | 'refused';

/** Thrown by a fetcher. `message` is shown to the code: no credentials, URLs of secrets or PII. */
export class ConnectionCallError extends Error {
  override readonly name = 'ConnectionCallError';
  constructor(
    readonly failure: ConnectionCallFailure,
    message: string,
  ) {
    super(message);
  }
}

export interface ConnectionFetcher {
  fetch(call: ConnectionCall): Promise<SandboxFetchResponse>;
}

/** The fetcher before stored connections exist (T2.5): every connection is unknown. */
export const noConnections: ConnectionFetcher = {
  async fetch(call) {
    throw new ConnectionCallError(
      'not_found',
      `Connection ${call.connectionId} is not set up in this workspace.`,
    );
  },
};
