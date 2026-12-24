// Content Security Policy for the console (SPEC SEC-07, T8.4, D-175). `proxy.ts` makes a fresh
// nonce for every document request and sends this policy on the request (Next.js reads the nonce
// from it and puts it on its own scripts) and on the response.
//
// Scripts: only those carrying the nonce, plus what they load ('strict-dynamic'); no inline event
// handlers, no eval in production. Styles: 'unsafe-inline' because Radix, CodeMirror, React Flow
// and sonner set style attributes and insert <style> elements a nonce cannot cover (D-175).
// Everything else is same-origin only; the console never embeds or is embedded by another site.

export const CSP_HEADER = 'Content-Security-Policy';
/** Request header that carries the nonce to server components (the root layout's theme script). */
export const NONCE_HEADER = 'x-nonce';

export type CspOptions = {
  nonce: string;
  /** `next dev` needs eval (React's error overlay) and its HMR web socket. */
  dev: boolean;
  /** Plain-HTTP origins (local E2E, `pnpm dev`) must not be upgraded to HTTPS. */
  upgradeInsecureRequests: boolean;
};

/** 16 random bytes, base64: unguessable and unique per response (CSP3 §2.3.1). */
export function createNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function buildCsp({ nonce, dev, upgradeInsecureRequests }: CspOptions): string {
  const directives: Array<[string, ...string[]]> = [
    ['default-src', "'self'"],
    [
      'script-src',
      "'self'",
      `'nonce-${nonce}'`,
      "'strict-dynamic'",
      ...(dev ? ["'unsafe-eval'"] : []),
    ],
    ['script-src-attr', "'none'"],
    ['style-src', "'self'", "'unsafe-inline'"],
    ['img-src', "'self'", 'data:', 'blob:'],
    ['font-src', "'self'", 'data:'],
    // Same-origin fetches and the live stream (`/v1/stream`, D-90); the dev server's HMR socket.
    ['connect-src', "'self'", ...(dev ? ['ws:', 'wss:'] : [])],
    ['worker-src', "'self'", 'blob:'],
    ['manifest-src', "'self'"],
    ['media-src', "'self'"],
    ['frame-src', "'none'"],
    ['object-src', "'none'"],
    ['base-uri', "'none'"],
    ['form-action', "'self'"],
    ['frame-ancestors', "'none'"],
    ...(upgradeInsecureRequests ? [['upgrade-insecure-requests'] as [string]] : []),
  ];
  return directives.map((parts) => parts.join(' ')).join('; ');
}
