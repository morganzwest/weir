// Outbound HTTPS for HTTP steps and connections (D-106). The host is resolved once per request and
// every resolved address must be public (isPublicAddress); the socket then connects to a checked
// address, so a name that resolves differently a moment later (DNS rebinding) cannot reach an
// internal service. Redirects are never followed; time and response size are bounded.

import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { rootCertificates } from 'node:tls';
import { isPublicAddress } from './address';
import { isPrivateNetworkAddress } from './egress';

export interface HttpRequest {
  method: string;
  url: URL;
  /** Header names as given; values are single-line strings. */
  headers: Readonly<Record<string, string>>;
  body?: string;
  signal: AbortSignal;
}

export interface HttpResponse {
  status: number;
  /** Lower-case names; repeated headers joined with ", ". */
  headers: Record<string, string>;
  body: string;
}

export interface HttpTransport {
  send(request: HttpRequest): Promise<HttpResponse>;
}

export type HttpTransportErrorCode =
  /** The host is, or resolves to, an address steps may not reach. */
  | 'blocked_address'
  /** The host name could not be resolved. */
  | 'dns'
  | 'timeout'
  /** Connection refused or reset, TLS failure, malformed response. */
  | 'network'
  | 'too_large'
  | 'aborted'
  | 'unsupported_scheme';

/** Transport failure. Messages name no header values and no body content. */
export class HttpTransportError extends Error {
  override readonly name = 'HttpTransportError';
  readonly code: HttpTransportErrorCode;
  /** True when the request may have reached the service (a repeat could apply twice). */
  readonly maybeApplied: boolean;

  constructor(
    code: HttpTransportErrorCode,
    message: string,
    options: { cause?: unknown; maybeApplied?: boolean } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.maybeApplied = options.maybeApplied ?? false;
  }
}

const HTTP_LIMITS = {
  connectTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  maxResponseBytes: 1024 * 1024,
} as const;

type RequestFn = (
  options: RequestOptions,
  callback: (res: IncomingMessage) => void,
) => ClientRequest;

export interface HttpsTransportOptions {
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  /** Tests only: plain HTTP against a local server. */
  request?: RequestFn;
  scheme?: 'https:' | 'http:';
  /** Tests only: which resolved addresses may be used. */
  isAllowedAddress?: (address: string) => boolean;
  /**
   * Exact host names that may also resolve to private network addresses (D-110), from
   * WEIR_EGRESS_PRIVATE_HOSTS. Loopback, link-local and other special ranges stay blocked.
   */
  privateHosts?: ReadonlySet<string>;
  /** D-212: extra CA certificates (PEM) trusted on top of the public roots. */
  extraCa?: readonly string[];
  /** Tests only: DNS resolution. */
  resolve?: (hostname: string) => Promise<LookupAddress[]>;
}

const defaultResolve = (hostname: string) =>
  new Promise<LookupAddress[]>((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) =>
      error ? reject(error) : resolve(addresses),
    );
  });

/** The production transport over `node:https` (D-106). */
export function createHttpsTransport(options: HttpsTransportOptions = {}): HttpTransport {
  const connectTimeoutMs = options.connectTimeoutMs ?? HTTP_LIMITS.connectTimeoutMs;
  const requestTimeoutMs = options.requestTimeoutMs ?? HTTP_LIMITS.requestTimeoutMs;
  const maxResponseBytes = options.maxResponseBytes ?? HTTP_LIMITS.maxResponseBytes;
  const request = options.request ?? (httpsRequest as RequestFn);
  const scheme = options.scheme ?? 'https:';
  const allowed = options.isAllowedAddress ?? isPublicAddress;
  const resolve = options.resolve ?? defaultResolve;
  const ca = options.extraCa?.length ? [...rootCertificates, ...options.extraCa] : undefined;
  const privateHosts = options.privateHosts ?? new Set<string>();

  return {
    async send(req) {
      if (req.url.protocol !== scheme) {
        throw new HttpTransportError('unsupported_scheme', 'Only https URLs can be called.');
      }
      const hostname = req.url.hostname.replace(/^\[(.*)\]$/, '$1');
      const blocked = () =>
        new HttpTransportError(
          'blocked_address',
          `${hostname} is not a public internet address, so steps can't call it.`,
        );

      let addresses: LookupAddress[];
      if (isIP(hostname)) {
        addresses = [{ address: hostname, family: isIP(hostname) }];
      } else {
        try {
          addresses = await resolve(hostname);
        } catch (error) {
          throw new HttpTransportError('dns', `${hostname} could not be found.`, { cause: error });
        }
      }
      // Every address must be allowed: the socket may pick any of them. A host the operator listed
      // (D-110, names only, never IP literals) may also use private network addresses.
      const listed = !isIP(hostname) && privateHosts.has(hostname.toLowerCase().replace(/\.$/, ''));
      const usable = (address: string) =>
        allowed(address) || (listed && isPrivateNetworkAddress(address));
      if (addresses.length === 0 || !addresses.every((a) => usable(a.address))) throw blocked();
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

      return new Promise<HttpResponse>((resolvePromise, reject) => {
        let settled = false;
        // The request is written once the connection (and TLS) is ready, never before.
        let sent = false;
        const timers: ReturnType<typeof setTimeout>[] = [];
        const finish = (error: HttpTransportError | null, response?: HttpResponse) => {
          if (settled) return;
          settled = true;
          for (const timer of timers) clearTimeout(timer);
          req.signal.removeEventListener('abort', onAbort);
          if (error) {
            outgoing.destroy();
            reject(error);
          } else if (response) {
            resolvePromise(response);
          }
        };
        const onAbort = () =>
          finish(
            new HttpTransportError('aborted', 'The request was cancelled.', { maybeApplied: sent }),
          );

        const outgoing = request(
          {
            method: req.method,
            protocol: scheme,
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
            ...(ca ? { ca } : {}),
            ...(isIP(hostname) ? {} : { servername: hostname }),
          },
          (res) => {
            const chunks: Buffer[] = [];
            let size = 0;
            res.on('data', (chunk: Buffer) => {
              size += chunk.byteLength;
              if (size > maxResponseBytes) {
                finish(
                  new HttpTransportError('too_large', 'The response is larger than 1 MB.', {
                    maybeApplied: true,
                  }),
                );
                res.destroy();
                return;
              }
              chunks.push(chunk);
            });
            res.on('error', (error) =>
              finish(
                new HttpTransportError('network', 'The response was cut off.', {
                  cause: error,
                  maybeApplied: true,
                }),
              ),
            );
            res.on('end', () => {
              const headers: Record<string, string> = {};
              for (const [name, value] of Object.entries(res.headers)) {
                if (value === undefined) continue;
                headers[name] = Array.isArray(value) ? value.join(', ') : value;
              }
              finish(null, {
                status: res.statusCode ?? 0,
                headers,
                body: Buffer.concat(chunks).toString('utf8'),
              });
            });
          },
        );

        outgoing.on('error', (error: NodeJS.ErrnoException) => {
          finish(
            error instanceof HttpTransportError
              ? error
              : new HttpTransportError('network', 'The service could not be reached.', {
                  cause: error,
                  maybeApplied: sent,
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
                new HttpTransportError(
                  'timeout',
                  `The service did not accept a connection within ${Math.round(connectTimeoutMs / 1000)} s.`,
                ),
              ),
            connectTimeoutMs,
          );
          timers.push(timer);
          socket.once('connect', () => clearTimeout(timer));
          socket.once(scheme === 'https:' ? 'secureConnect' : 'connect', () => {
            sent = true;
          });
        });
        timers.push(
          setTimeout(
            () =>
              finish(
                new HttpTransportError(
                  'timeout',
                  `The service did not answer within ${Math.round(requestTimeoutMs / 1000)} s.`,
                  { maybeApplied: sent },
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
