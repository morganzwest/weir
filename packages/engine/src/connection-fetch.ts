// The real `ConnectionFetcher` for code steps' `weir.fetch` (SPEC §7.5, D-100, D-106, D-108):
// stored connections opened with the vault, the request path resolved inside the connection's base
// URL, the call's side-effect key forwarded as `Idempotency-Key` (unless the code set its own), and
// the same public-address transport as HTTP steps.

import {
  hasEncodedPathSeparator,
  isUrlInsideBase,
  methodChangesData,
  reservedHeaderProblem,
  type SandboxFetchResponse,
} from '@weir/schemas';
import { ConnectionCallError, type ConnectionFetcher } from './connection-fetcher';
import { ConnectionError, type ConnectionResolver } from './connection-store';
import { type HttpTransport, HttpTransportError } from './http/transport';

/** Response headers never handed to code: they may carry the service's session secrets. */
const HIDDEN_RESPONSE_HEADERS: ReadonlySet<string> = new Set(['set-cookie', 'set-cookie2']);

export function storedConnectionFetcher(deps: {
  connections: ConnectionResolver;
  transport: HttpTransport;
}): ConnectionFetcher {
  return {
    async fetch(call): Promise<SandboxFetchResponse> {
      const workspaceId = call.tenant.workspaceIds[0];
      if (!workspaceId) throw new ConnectionCallError('not_found', 'No workspace for this call.');
      let connection: Awaited<ReturnType<ConnectionResolver['resolve']>>;
      try {
        connection = await deps.connections.resolve(
          { orgId: call.tenant.orgId, workspaceId },
          call.connectionId,
        );
      } catch (error) {
        if (error instanceof ConnectionError) {
          throw new ConnectionCallError(error.retryable ? 'unavailable' : 'refused', error.message);
        }
        throw error;
      }
      if (!connection) {
        throw new ConnectionCallError(
          'not_found',
          `Connection ${call.connectionId} is not set up in this workspace.`,
        );
      }

      const { request } = call;
      const url = new URL(`${connection.baseUrl}${request.path}`);
      for (const [name, value] of Object.entries(request.query ?? {})) {
        url.searchParams.append(name, String(value));
      }
      // URL parsing resolves `..` segments before this check, but keeps %2F and %5C encoded, and
      // many services decode those before routing: `/..%2Fadmin` is refused separately (D-113).
      if (!isUrlInsideBase(url, connection.baseUrl)) {
        throw new ConnectionCallError(
          'refused',
          `The path is outside the ${connection.name} connection.`,
        );
      }
      if (hasEncodedPathSeparator(url, connection.baseUrl)) {
        throw new ConnectionCallError(
          'refused',
          `The path has an encoded slash or backslash, which the ${connection.name} connection does not allow.`,
        );
      }

      const headers = new Map<string, [string, string]>();
      const put = (name: string, value: string) => headers.set(name.toLowerCase(), [name, value]);
      for (const [name, value] of Object.entries(request.headers ?? {})) {
        if (name.toLowerCase() !== 'idempotency-key' && reservedHeaderProblem(name)) {
          throw new ConnectionCallError('refused', `Weir sets the ${name} header itself.`);
        }
        if (/[\r\n\0]/.test(value)) {
          throw new ConnectionCallError('refused', `The ${name} header has a line break.`);
        }
        put(name, value);
      }
      for (const [name, value] of Object.entries(connection.headers)) put(name, value);
      if (!headers.has('user-agent')) put('User-Agent', 'Weir');
      if (!headers.has('idempotency-key')) put('Idempotency-Key', call.idempotencyKey);

      let body: string | undefined;
      if (request.body !== undefined && request.method !== 'GET') {
        const text = typeof request.body === 'string';
        body = text ? (request.body as string) : JSON.stringify(request.body);
        if (!headers.has('content-type')) {
          put('Content-Type', text ? 'text/plain; charset=utf-8' : 'application/json');
        }
      }

      // ADR 0009: an empty object, so code that reads a field of the answer carries on.
      if (call.simulate && methodChangesData(request.method)) {
        return { status: 200, headers: {}, body: {}, simulated: true };
      }

      let response: Awaited<ReturnType<HttpTransport['send']>>;
      try {
        response = await deps.transport.send({
          method: request.method,
          url,
          headers: Object.fromEntries(headers.values()),
          ...(body === undefined ? {} : { body }),
          signal: call.signal,
        });
      } catch (error) {
        if (error instanceof HttpTransportError) {
          const final = ['blocked_address', 'too_large', 'unsupported_scheme'].includes(error.code);
          throw new ConnectionCallError(final ? 'refused' : 'unavailable', error.message);
        }
        throw error;
      }

      const shown: Record<string, string> = {};
      for (const [name, value] of Object.entries(response.headers)) {
        if (!HIDDEN_RESPONSE_HEADERS.has(name)) shown[name] = value;
      }
      let parsed: unknown = response.body;
      if (/json/i.test(response.headers['content-type'] ?? '') && response.body.trim() !== '') {
        try {
          parsed = JSON.parse(response.body);
        } catch {
          parsed = response.body;
        }
      }
      return { status: response.status, headers: shown, body: parsed };
    },
  };
}
