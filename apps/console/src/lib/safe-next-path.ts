/**
 * Where to go after sign-in: a same-origin path from the `next` parameter, or `/`. Rejects
 * absolute URLs, protocol-relative `//host` and backslash tricks, so the parameter cannot be used
 * as an open redirect. The check runs on the normalised result as well as the raw value, because
 * WHATWG URL parsing can turn a harmless-looking path such as `/.//evil.example`,
 * `/%2e//evil.example` or `/x/..//evil.example` into the pathname `//evil.example`, which a
 * browser then reads as another host.
 */
const BACKSLASH = String.fromCharCode(92);
const ORIGIN = 'http://weir.invalid';

const unsafe = (path: string) =>
  !path.startsWith('/') || path.startsWith('//') || path.includes(BACKSLASH);

export function safeNextPath(next: string | null | undefined): string {
  if (!next || unsafe(next)) return '/';
  try {
    const url = new URL(next, ORIGIN);
    if (url.origin !== ORIGIN || unsafe(url.pathname)) return '/';
    const path = `${url.pathname}${url.search}${url.hash}`;
    // Belt and braces: the value we hand to redirect() must itself resolve to our origin.
    if (new URL(path, ORIGIN).origin !== ORIGIN) return '/';
    return path;
  } catch {
    return '/';
  }
}
