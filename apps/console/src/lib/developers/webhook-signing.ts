// Developers > Webhooks: where senders deliver and how they sign (SPEC FR-113, SEC-08, D-13, D-124,
// D-165). Pure, so the page and the unit test agree on one rendering. The example reads the secret
// from the environment; it never contains one.

/**
 * The origin webhook URLs use. With WEIR_DOMAIN it is D-13's canonical `https://hooks.{domain}`
 * (Caddy's hooks host, mirroring the MCP URL); otherwise the public api.
 */
export function webhookBaseUrl({
  domain,
  apiBaseUrl,
}: {
  domain?: string | undefined;
  apiBaseUrl: string;
}): string {
  const host = domain?.trim();
  return host ? `https://hooks.${host}` : apiBaseUrl.replace(/\/+$/, '');
}

/** Copy of the "How to sign deliveries" card. */
export const SIGNING_COPY = {
  title: 'How to sign deliveries',
  description: 'HMAC-SHA256 with the endpoint’s signing secret',
  steps: [
    'Send the JSON body as application/json, exactly the bytes you signed.',
    'Sign the string {t}.{body}: the current Unix time in seconds, a full stop, then the raw body.',
    'Send the header Weir-Signature: t=<unix seconds>,v1=<hex signature>. The time must be within 5 minutes of ours.',
    'Sending the same signed request again returns 200 with the first event, so retries never publish twice.',
  ],
} as const;

/** A Node.js (18+) sender for `url`. The `${…}` are the example's own template literals. */
export function webhookSigningExample(url: string): string {
  return [
    'import { createHmac } from "node:crypto";',
    '',
    'const body = JSON.stringify({ reservationId: "AA-24811" });',
    'const t = Math.floor(Date.now() / 1000);',
    'const v1 = createHmac("sha256", process.env.WEIR_WEBHOOK_SECRET)',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: code shown to the sender.
    '  .update(`${t}.${body}`)',
    '  .digest("hex");',
    '',
    `await fetch(${JSON.stringify(url)}, {`,
    '  method: "POST",',
    '  headers: {',
    '    "Content-Type": "application/json",',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: code shown to the sender.
    '    "Weir-Signature": `t=${t},v1=${v1}`,',
    '  },',
    '  body,',
    '});',
    '',
  ].join('\n');
}
