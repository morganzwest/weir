// Fetching IdP metadata from a URL (T7.3, D-158, D-168). The request goes through the SSRF-guarded
// transport of MCP connectors (D-106): https only, every resolved address must be public and the
// socket is pinned to a checked address (no DNS rebinding), no redirects, 10 s and 1 MB limits.
// With the development flag WEIR_MCP_ALLOW_PRIVATE=true, http and loopback or private
// addresses are allowed too (a local test IdP); link-local stays blocked even then. Every failure
// after the URL check reads the same, so the error cannot be used to probe internal services.

import type { LookupAddress } from 'node:dns';
import { checkMcpUrl, createMcpTransport, mcpAllowPrivateFromEnv } from '@weir/mcp-client';
import { SSO_COPY, SSO_METADATA_MAX_BYTES } from '@weir/schemas';
import { SamlConfigError } from './saml';

export interface MetadataFetchOptions {
  /** The development flag; defaults to WEIR_MCP_ALLOW_PRIVATE. */
  allowPrivate?: boolean;
  /** Tests only: DNS resolution. */
  resolve?: (hostname: string) => Promise<LookupAddress[]>;
}

/** GETs the metadata document at `url`, or throws a SamlConfigError on `metadataUrl`. */
export async function fetchIdpMetadata(
  url: string,
  options: MetadataFetchOptions = {},
): Promise<string> {
  const allowPrivate = options.allowPrivate ?? mcpAllowPrivateFromEnv();
  const problem = checkMcpUrl(url, { allowPrivate });
  if (problem) {
    throw new SamlConfigError(
      'metadataUrl',
      problem.code === 'blocked_address' ? problem.message : SSO_COPY.metadataUrlInvalid,
    );
  }
  const transport = createMcpTransport({
    allowPrivate,
    connectTimeoutMs: 10_000,
    requestTimeoutMs: 10_000,
    maxResponseBytes: SSO_METADATA_MAX_BYTES,
    ...(options.resolve ? { resolve: options.resolve } : {}),
  });
  try {
    const response = await transport.send({
      method: 'GET',
      url: new URL(url.trim()),
      headers: { accept: 'application/samlmetadata+xml, application/xml, text/xml' },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status < 200 || response.status >= 300) throw new Error('status');
    return response.body;
  } catch {
    throw new SamlConfigError('metadataUrl', SSO_COPY.metadataUrlFailed);
  }
}
