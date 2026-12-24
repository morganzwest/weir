// The loopback listener for the authorisation code (RFC 8252 §7.3): bound to 127.0.0.1 on a port
// the OS picks, it accepts one GET /callback whose Host header is exactly 127.0.0.1:{port} (which
// blocks DNS rebinding), answers with a static page that loads nothing and leaks no referrer, and
// closes. It gives up after 5 minutes.

import { createServer, type Server } from 'node:http';
import { CliError, EXIT } from '../errors';
import { sameSecret } from './pkce';

const CALLBACK_TIMEOUT_MS = 5 * 60_000;

interface CallbackResult {
  code: string;
}

export interface Listener {
  port: number;
  redirectUri: string;
  /** Resolves with the code once the browser comes back with the right state. */
  result: Promise<CallbackResult>;
  close(): void;
}

const page = (title: string, text: string) => `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8"><title>${title}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#fff;color:#16181d}@media(prefers-color-scheme:dark){body{background:#101216;color:#e8eaed}}main{max-width:32rem;padding:2rem}h1{font-size:1.5rem;margin:0 0 .5rem}</style>
</head><body><main><h1>${title}</h1><p>${text}</p></main></body></html>`;

const SECURITY_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
} as const;

export async function startListener(
  expectedState: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Listener> {
  let settle: { resolve: (r: CallbackResult) => void; reject: (e: Error) => void } | undefined;
  const result = new Promise<CallbackResult>((resolve, reject) => {
    settle = { resolve, reject };
  });
  let done = false;
  let port = 0;
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.headers.host !== `127.0.0.1:${port}`) {
      response.writeHead(400, SECURITY_HEADERS).end(page('Wrong address', 'Use 127.0.0.1.'));
      return;
    }
    if (request.method !== 'GET' || url.pathname !== '/callback' || done) {
      response.writeHead(404, SECURITY_HEADERS).end(page('Not found', 'Nothing here.'));
      return;
    }
    done = true;
    const state = url.searchParams.get('state') ?? '';
    const code = url.searchParams.get('code');
    const error = url.searchParams.get('error');
    let failure: CliError | null = null;
    if (!sameSecret(state, expectedState)) {
      failure = new CliError(
        EXIT.notSignedIn,
        'The sign-in response did not match this attempt, so it was ignored. Run weir login again.',
      );
    } else if (error) {
      failure = new CliError(
        EXIT.notSignedIn,
        error === 'access_denied'
          ? 'Access was not allowed in the browser. Run weir login to try again.'
          : `Sign-in failed (${error.slice(0, 60)}). Run weir login to try again.`,
      );
    } else if (!code) {
      failure = new CliError(
        EXIT.notSignedIn,
        'The browser came back without a code. Run weir login again.',
      );
    }
    if (failure) {
      response
        .writeHead(400, SECURITY_HEADERS)
        .end(page('Not signed in', 'Go back to the terminal to see what happened.'));
      settle?.reject(failure);
    } else {
      response
        .writeHead(200, SECURITY_HEADERS)
        .end(page('Signed in', 'You can close this tab and go back to the terminal.'));
      settle?.resolve({ code: code as string });
    }
    close();
  });

  const timer = setTimeout(() => {
    settle?.reject(
      new CliError(EXIT.notSignedIn, 'Sign-in timed out after 5 minutes. Run weir login again.'),
    );
    close();
  }, options.timeoutMs ?? CALLBACK_TIMEOUT_MS);
  timer.unref?.();

  const onAbort = () => {
    settle?.reject(new CliError(EXIT.interrupted, 'Sign-in cancelled.'));
    close();
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  function close() {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    server.close();
    server.closeAllConnections?.();
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  port = typeof address === 'object' && address ? address.port : 0;
  // Unhandled until the caller awaits it; keep Node from reporting it early.
  result.catch(() => undefined);
  return { port, redirectUri: `http://127.0.0.1:${port}/callback`, result, close };
}
