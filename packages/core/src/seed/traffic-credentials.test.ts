// The demo traffic credentials file is sealed at rest (golden rule 6, D-140).

import { describe, expect, it } from 'vitest';
import {
  newTrafficKey,
  openTrafficCredentials,
  parseTrafficKey,
  sealTrafficCredentials,
  type TrafficCredentials,
} from './traffic-credentials';

const credentials: TrafficCredentials = {
  version: 1,
  orgSlug: 'nqg',
  workspaces: {
    arvel: {
      workspaceId: 'ws_arvel',
      apiKeyId: 'key_arvel',
      apiKey: 'cdt_arvel_secret',
      webchat: { slug: 'website-chat', secret: 'whsec_arvel' },
    },
    ndk: {
      workspaceId: 'ws_ndk',
      apiKeyId: 'key_ndk',
      apiKey: 'cdt_ndk_secret',
      webchat: { slug: 'website-chat', secret: 'whsec_ndk' },
    },
    ngn: { workspaceId: 'ws_ngn', apiKeyId: 'key_ngn', apiKey: 'cdt_ngn_secret', webchat: null },
  },
};

function key(): Uint8Array {
  const parsed = parseTrafficKey(newTrafficKey());
  if (!parsed) throw new Error('no key');
  return parsed;
}

describe('demo traffic credentials file (D-140)', () => {
  it('holds no secret in the clear and opens with its key', () => {
    const k = key();
    const text = sealTrafficCredentials(credentials, k);
    for (const secret of ['cdt_', 'whsec_', 'ws_arvel']) expect(text).not.toContain(secret);
    expect(JSON.parse(text)).toMatchObject({ kind: 'weir-demo-traffic', version: 2 });
    expect(openTrafficCredentials(text, k)).toEqual(credentials);
    // A fresh IV every time.
    expect(sealTrafficCredentials(credentials, k)).not.toBe(text);
  });

  it('does not open with another key, when tampered with, or from an older plaintext file', () => {
    const k = key();
    const text = sealTrafficCredentials(credentials, k);
    expect(openTrafficCredentials(text, key())).toBeNull();
    const sealed = JSON.parse(text) as { data: string };
    const data = Buffer.from(sealed.data, 'base64');
    data[0] = (data[0] ?? 0) ^ 1;
    const tampered = JSON.stringify({ ...sealed, data: data.toString('base64') });
    expect(openTrafficCredentials(tampered, k)).toBeNull();
    expect(openTrafficCredentials(JSON.stringify(credentials), k)).toBeNull();
    expect(openTrafficCredentials(null, k)).toBeNull();
    expect(openTrafficCredentials('not json', k)).toBeNull();
  });

  it('reads only 32-byte base64 key files', () => {
    expect(parseTrafficKey(newTrafficKey())?.byteLength).toBe(32);
    expect(parseTrafficKey('short')).toBeNull();
    expect(parseTrafficKey(Buffer.alloc(16).toString('base64'))).toBeNull();
    expect(() => sealTrafficCredentials(credentials, new Uint8Array(16))).toThrow();
  });
});
