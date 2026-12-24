import { createHash } from 'node:crypto';
import { API_KEY_PATTERN, API_KEY_PREFIX_PATTERN, apiKeyPrefix } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { generateApiKeySecret, hashApiKeySecret, secretMatchesHash } from './secret';

describe('generateApiKeySecret (D-86)', () => {
  it('makes cdt_ plus 40 base32 characters whose prefix is a valid stored prefix', () => {
    for (let i = 0; i < 50; i++) {
      const secret = generateApiKeySecret();
      expect(secret).toMatch(API_KEY_PATTERN);
      expect(apiKeyPrefix(secret)).toMatch(API_KEY_PREFIX_PATTERN);
    }
  });

  it('maps every random byte to one character without bias (low five bits)', () => {
    const bytes = Buffer.from(Array.from({ length: 40 }, (_, i) => i * 8 + (i % 32)));
    const secret = generateApiKeySecret(() => bytes);
    expect(secret.slice(4)).toBe(
      [...bytes].map((b) => '0123456789abcdefghjkmnpqrstvwxyz'.charAt(b & 31)).join(''),
    );
  });

  it('does not repeat itself', () => {
    const secrets = new Set(Array.from({ length: 200 }, () => generateApiKeySecret()));
    expect(secrets.size).toBe(200);
  });
});

describe('hashApiKeySecret and secretMatchesHash (SEC-04)', () => {
  const secret = generateApiKeySecret();

  it('stores the lower-case hex SHA-256 of the whole secret', () => {
    expect(hashApiKeySecret(secret)).toBe(createHash('sha256').update(secret).digest('hex'));
  });

  it('matches only the exact secret', () => {
    const hash = hashApiKeySecret(secret);
    expect(secretMatchesHash(secret, hash)).toBe(true);
    expect(secretMatchesHash(`${secret.slice(0, -1)}0`, hash)).toBe(secret.endsWith('0'));
    expect(secretMatchesHash(secret.toUpperCase(), hash)).toBe(false);
    expect(secretMatchesHash('', hash)).toBe(false);
  });

  it('never matches a malformed stored hash', () => {
    expect(secretMatchesHash(secret, 'not-hex')).toBe(false);
    expect(secretMatchesHash(secret, hashApiKeySecret(secret).slice(2))).toBe(false);
  });
});
