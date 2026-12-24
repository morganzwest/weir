// The public API's base URL for examples shown in the console, such as the Contract page's curl
// call (T3.2, D-119). WEIR_PUBLIC_API_URL wins; production derives `https://api.{domain}` from
// WEIR_DOMAIN (the Caddyfile's api host); local development uses the api the console proxies to.

const LOCAL_API = 'http://127.0.0.1:3001';

function httpOrigin(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

export function publicApiUrl(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const domain = env.WEIR_DOMAIN?.trim();
  return (
    httpOrigin(env.WEIR_PUBLIC_API_URL) ??
    (domain ? httpOrigin(`https://api.${domain}`) : null) ??
    httpOrigin(env.WEIR_API_URL) ??
    LOCAL_API
  );
}
