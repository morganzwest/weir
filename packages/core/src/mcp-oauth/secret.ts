// Secrets of the workspace MCP server's OAuth (SEC-04, D-264): client secrets, authorization
// codes, access tokens and refresh tokens. Each is a tag and 40 random characters of the API key
// alphabet (200 bits); only its SHA-256 and its 12-character prefix are stored. PKCE (RFC 7636)
// is S256 only.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  API_KEY_ALPHABET,
  MCP_OAUTH_SECRET_RANDOM_LENGTH,
  MCP_OAUTH_TAGS,
  type McpOAuthSecretKind,
  PKCE_CHALLENGE_PATTERN,
  PKCE_VERIFIER_PATTERN,
} from '@weir/schemas';
import { hashApiKeySecret, type RandomBytes, secretMatchesHash } from '../api-keys/secret';

/** A new secret of this kind: its tag and 40 characters (no modulo bias, as API keys). */
export function generateMcpOAuthSecret(
  kind: McpOAuthSecretKind,
  random: RandomBytes = randomBytes,
): string {
  const bytes = random(MCP_OAUTH_SECRET_RANDOM_LENGTH);
  let body = '';
  for (let i = 0; i < MCP_OAUTH_SECRET_RANDOM_LENGTH; i++) {
    body += API_KEY_ALPHABET.charAt((bytes[i] ?? 0) & 31);
  }
  return `${MCP_OAUTH_TAGS[kind]}${body}`;
}

/** Lower-case hex SHA-256 of the whole secret, as stored. */
export const hashMcpOAuthSecret = hashApiKeySecret;

/** Constant-time comparison of a presented secret with a stored hash. */
export const mcpOAuthSecretMatches = secretMatchesHash;

/** The S256 challenge of a PKCE verifier: base64url of its SHA-256, without padding. */
export function pkceS256(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

/**
 * True when `verifier` is a well-formed RFC 7636 verifier whose S256 challenge is `challenge`. The
 * comparison takes the same time whichever character differs.
 */
export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!PKCE_VERIFIER_PATTERN.test(verifier) || !PKCE_CHALLENGE_PATTERN.test(challenge)) {
    return false;
  }
  const presented = Buffer.from(pkceS256(verifier), 'ascii');
  const stored = Buffer.from(challenge, 'ascii');
  return presented.length === stored.length && timingSafeEqual(presented, stored);
}
