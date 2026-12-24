// Outbound HTTP for MCP connections (T7.10). Like the HTTP step transport (D-106): the host is
// resolved once per request, every resolved address must pass the SSRF guard, and the socket
// connects to a checked address, so DNS rebinding cannot reach an internal service. Redirects are
// never followed; time and response size are bounded. For `text/event-stream` answers the caller
// can stop reading as soon as the answer it waits for has arrived.

import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { type ClientRequest, request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { isAllowedMcpAddress } from './address';
import { McpError } from './errors';
import { checkMcpUrl, MCP_URL_COPY } from './url';

export interface McpHttpRequest {
  method: 'GET' | 'POST' | 'DELETE';
  url: URL;
  headers: Readonly<Record<string, string>>;
  body?: string;
  signal: AbortSignal;
  /**
   * For streamed answers: called with the text received so far; returning true ends the read
   * there (the rest of the stream is not needed).
   */
  done?: (textSoFar: string) => boolean;
}

export interface McpHttpResponse {
  status: number;
  /** Lower-case names; repeated headers joined with ", ". */
  headers: Record<string, string>;
  body: string;
}

export interface McpTransport {
  send(request: McpHttpRequest): Promise<McpHttpResponse>;
}

export const MCP_HTTP_LIMITS = {
  connectTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  maxResponseBytes: 1024 * 1024,
} as const;

export interface McpTransportOptions {
  /** The development flag: loopback and private networks are reachable too. */
  allowPrivate: boolean;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  /** Tests only: DNS resolution. */
  resolve?: (hostname: string) => Promise<LookupAddress[]>;
}

const defaultResolve = (hostname: string) =>
  new Promise<LookupAddress[]>((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) =>
      error ? reject(error) : resolve(addresses),
    );
  });

type RequestFn = (
  options: RequestOptions,
  callback: (res: IncomingMessage) => void,
) => ClientRequest;

/** The guarded transport over `node:https` (and `node:http` with the development flag). */
export function createMcpTransport(options: McpTransportOptions): McpTransport {
  const connectTimeoutMs = options.connectTimeoutMs ?? MCP_HTTP_LIMITS.connectTimeoutMs;
  const requestTimeoutMs = options.requestTimeoutMs ?? MCP_HTTP_LIMITS.requestTimeoutMs;
  const maxResponseBytes = options.maxResponseBytes ?? MCP_HTTP_LIMITS.maxResponseBytes;
  const resolve = options.resolve ?? defaultResolve;
  const { allowPrivate } = options;

  return {
    async send(req) {
      const problem = checkMcpUrl(req.url.toString(), { allowPrivate });
      if (problem) throw new McpError(problem.code, problem.message, { retryable: false });
      const hostname = req.url.hostname.replace(/^\[(.*)\]$/, '$1');
      const blocked = () =>
        new McpError('blocked_address', MCP_URL_COPY.blocked(hostname), { retryable: false });

      let addresses: LookupAddress[];
      if (isIP(hostname)) {
        addresses = [{ address: hostname, family: isIP(hostname) }];
      } else {
        try {
          addresses = await resolve(hostname);
        } catch (error) {
          throw new McpError('dns', `${hostname} could not be found.`, {
            retryable: true,
            cause: error,
          });
        }
      }
      if (
        addresses.length === 0 ||
        !addresses.every((a) => isAllowedMcpAddress(a.address, allowPrivate))
      ) {
        throw blocked();
      }
      const pinned: LookupFunction = (_name, lookupOptions, callback) => {
        const family = typeof lookupOptions === 'object' ? lookupOptions.family : undefined;
        const usable = addresses.filter(
          (a) => family === undefined || family === 0 || a.family === family,
        );
        if (typeof lookupOptions === 'object' && lookupOptions.all) {
          (callback as (err: Error | null, addresses: LookupAddress[]) => void)(null, usable);
          return;
        }
        const first = usable[0];
        if (!first) {
          callback(blocked(), '', 0);
          return;
        }
        callback(null, first.address, first.family);
      };
      const request = (req.url.protocol === 'http:' ? httpRequest : httpsRequest) as RequestFn;

      return new Promise<McpHttpResponse>((resolvePromise, reject) => {
        let settled = false;
        let sent = false;
        const timers: ReturnType<typeof setTimeout>[] = [];
        const finish = (error: McpError | null, response?: McpHttpResponse) => {
          if (settled) return;
          settled = true;
          for (const timer of timers) clearTimeout(timer);
          req.signal.removeEventListener('abort', onAbort);
          if (error) {
            outgoing.destroy();
            reject(error);
          } else if (response) {
            outgoing.destroy();
            resolvePromise(response);
          }
        };
        const onAbort = () =>
          finish(
            new McpError('aborted', 'The call was cancelled.', {
              retryable: true,
              maybeApplied: sent,
            }),
          );

        const outgoing = request(
          {
            method: req.method,
            protocol: req.url.protocol,
            hostname,
            port: req.url.port === '' ? undefined : Number(req.url.port),
            path: `${req.url.pathname}${req.url.search}`,
            headers: {
              ...req.headers,
              ...(req.body === undefined
                ? {}
                : { 'content-length': String(Buffer.byteLength(req.body, 'utf8')) }),
            },
            lookup: pinned,
            ...(isIP(hostname) ? {} : { servername: hostname }),
          },
          (res) => {
            const chunks: Buffer[] = [];
            let size = 0;
            const headers: Record<string, string> = {};
            for (const [name, value] of Object.entries(res.headers)) {
              if (value === undefined) continue;
              headers[name] = Array.isArray(value) ? value.join(', ') : value;
            }
            const streamed = /text\/event-stream/i.test(headers['content-type'] ?? '');
            const respond = () =>
              finish(null, {
                status: res.statusCode ?? 0,
                headers,
                body: Buffer.concat(chunks).toString('utf8'),
              });
            res.on('data', (chunk: Buffer) => {
              size += chunk.byteLength;
              if (size > maxResponseBytes) {
                finish(
                  new McpError('too_large', 'The MCP server answered with more than 1 MB.', {
                    retryable: false,
                    maybeApplied: true,
                  }),
                );
                return;
              }
              chunks.push(chunk);
              if (streamed && req.done?.(Buffer.concat(chunks).toString('utf8'))) respond();
            });
            res.on('error', (error) =>
              finish(
                new McpError('network', 'The answer of the MCP server was cut off.', {
                  retryable: true,
                  maybeApplied: true,
                  cause: error,
                }),
              ),
            );
            res.on('end', respond);
          },
        );

        outgoing.on('error', (error: NodeJS.ErrnoException) => {
          finish(
            error instanceof McpError
              ? error
              : new McpError('network', 'The MCP server could not be reached.', {
                  retryable: true,
                  maybeApplied: sent,
                  cause: error,
                }),
          );
        });
        outgoing.on('socket', (socket) => {
          if (!socket.connecting) {
            sent = true;
            return;
          }
          const timer = setTimeout(
            () =>
              finish(
                new McpError(
                  'timeout',
                  `The MCP server did not accept a connection within ${Math.round(connectTimeoutMs / 1000)} s.`,
                  { retryable: true },
                ),
              ),
            connectTimeoutMs,
          );
          timers.push(timer);
          socket.once('connect', () => {
            sent = true;
            clearTimeout(timer);
          });
        });
        timers.push(
          setTimeout(
            () =>
              finish(
                new McpError(
                  'timeout',
                  `The MCP server did not answer within ${Math.round(requestTimeoutMs / 1000)} s.`,
                  { retryable: true, maybeApplied: true },
                ),
              ),
            requestTimeoutMs,
          ),
        );
        if (req.signal.aborted) {
          onAbort();
          return;
        }
        req.signal.addEventListener('abort', onAbort, { once: true });
        outgoing.end(req.body);
      });
    },
  };
}
