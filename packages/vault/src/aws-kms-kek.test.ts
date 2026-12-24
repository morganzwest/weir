// The aws-kms KEK provider against recorded KMS wire traffic (fixtures/aws-kms.json, built by hand
// from the KMS API reference): the real SDK serialises the request and parses the response, a
// recording request handler stands in for the network.

import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { awsKmsKekProvider } from './aws-kms-kek';
import fixture from './fixtures/aws-kms.json' with { type: 'json' };
import { type KekContext, VaultError, type WrappedDek } from './kek';

interface Recorded {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

interface SeenRequest {
  method: string;
  hostname: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A KMS client that answers from `responses` in order and records what the SDK sent. */
function recordedKms(responses: Recorded[]) {
  const seen: SeenRequest[] = [];
  const handler = {
    async handle(request: {
      method: string;
      hostname: string;
      path: string;
      headers: Record<string, string>;
      body?: unknown;
    }) {
      const headers = Object.fromEntries(
        Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value]),
      );
      seen.push({
        method: request.method,
        hostname: request.hostname,
        path: request.path,
        headers,
        body: JSON.parse(String(request.body ?? '{}')),
      });
      const next = responses.shift();
      if (!next) throw new Error('No recorded response left.');
      return {
        response: {
          statusCode: next.status,
          headers: next.headers,
          body: Readable.from([Buffer.from(JSON.stringify(next.body))]),
        },
      };
    },
  };
  const provider = awsKmsKekProvider({
    keyArn: fixture.keyArn,
    clientConfig: {
      requestHandler: handler as never,
      credentials: { accessKeyId: 'AKIAFIXTURE', secretAccessKey: 'fixture-secret' },
      maxAttempts: 1,
    },
  });
  return { provider, seen };
}

const dek = Uint8Array.from(Buffer.from(fixture.dek, 'base64'));
const context = fixture.context as KekContext;

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof VaultError) return error.code;
    throw error;
  }
  throw new Error('Expected a VaultError.');
}

describe('aws-kms KEK provider (ADR 0002 §4, recorded fixtures)', () => {
  it('wraps with KMS Encrypt, binding the organisation as encryption context', async () => {
    const { provider, seen } = recordedKms([fixture.encrypt.response]);
    const wrapped = await provider.wrap(dek, context);
    expect(seen).toHaveLength(1);
    const [request] = seen;
    expect(request?.method).toBe(fixture.encrypt.request.method);
    expect(request?.path).toBe(fixture.encrypt.request.path);
    expect(request?.hostname).toBe(fixture.encrypt.request.host);
    expect(request?.headers['x-amz-target']).toBe(fixture.encrypt.request.headers['x-amz-target']);
    expect(request?.headers['content-type']).toBe(fixture.encrypt.request.headers['content-type']);
    expect(request?.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAFIXTURE\//);
    expect(request?.body).toEqual(fixture.encrypt.request.body);
    expect(wrapped).toEqual({
      provider: 'aws-kms',
      keyRef: fixture.keyArn,
      ciphertext: Uint8Array.from(
        Buffer.from(fixture.encrypt.response.body.CiphertextBlob, 'base64'),
      ),
    });
  });

  it('unwraps with KMS Decrypt pinned to the key ARN', async () => {
    const { provider, seen } = recordedKms([fixture.decrypt.response]);
    const wrapped: WrappedDek = {
      provider: 'aws-kms',
      keyRef: fixture.keyArn,
      ciphertext: Uint8Array.from(
        Buffer.from(fixture.encrypt.response.body.CiphertextBlob, 'base64'),
      ),
    };
    expect(Buffer.from(await provider.unwrap(wrapped, context))).toEqual(Buffer.from(dek));
    expect(seen[0]?.headers['x-amz-target']).toBe('TrentService.Decrypt');
    expect(seen[0]?.body).toEqual(fixture.decrypt.request.body);
  });

  it('reports a wrong context as a decrypt failure and access problems as unavailable', async () => {
    const wrapped: WrappedDek = {
      provider: 'aws-kms',
      keyRef: fixture.keyArn,
      ciphertext: new Uint8Array([1, 2, 3]),
    };
    const wrong = recordedKms([fixture.decryptWrongContext.response]);
    expect(await codeOf(wrong.provider.unwrap(wrapped, context))).toBe('vault_decrypt_failed');
    const denied = recordedKms([fixture.accessDenied.response]);
    const error = await denied.provider.wrap(dek, context).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VaultError);
    expect((error as VaultError).code).toBe('vault_unavailable');
    // The message is fixed copy: no ARN, role or AWS text reaches callers.
    expect((error as VaultError).message).toBe('The AWS KMS key could not be used.');
  });

  it('refuses keys wrapped elsewhere without calling KMS', async () => {
    const { provider, seen } = recordedKms([]);
    const other: WrappedDek = { provider: 'local-file', keyRef: 'sha256:0', ciphertext: dek };
    expect(await codeOf(provider.unwrap(other, context))).toBe('vault_decrypt_failed');
    expect(seen).toHaveLength(0);
  });

  it('needs a key ARN, not an alias or bare key ID', () => {
    for (const keyArn of [
      'alias/weir',
      '1234abcd-12ab-34cd-56ef-1234567890ab',
      'arn:aws:kms:eu-west-2:111122223333:alias/weir',
    ]) {
      expect(() => awsKmsKekProvider({ keyArn })).toThrow(VaultError);
    }
    expect(awsKmsKekProvider({ keyArn: fixture.keyArn }).keyRef).toBe(fixture.keyArn);
  });
});

// Live smoke test (one per adapter, skipped by default): WEIR_LIVE_AWS_KMS=1 and
// WEIR_LIVE_AWS_KMS_KEY_ARN, with AWS credentials from the default chain.
const live = process.env.WEIR_LIVE_AWS_KMS === '1' && process.env.WEIR_LIVE_AWS_KMS_KEY_ARN;
describe.skipIf(!live)('aws-kms KEK provider (live)', () => {
  it('round-trips a data key through the real KMS key', async () => {
    const provider = awsKmsKekProvider({
      keyArn: String(process.env.WEIR_LIVE_AWS_KMS_KEY_ARN),
    });
    await expect(provider.check()).resolves.toBeUndefined();
  });
});
