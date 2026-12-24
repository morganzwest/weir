// The `aws-kms` KEK provider (ADR 0002 §4, the AWS reference default; D-116). Data keys are
// wrapped with KMS Encrypt and unwrapped with KMS Decrypt under a symmetric key, with the
// organisation bound as the encryption context (KMS's additional authenticated data, also visible
// in CloudTrail, so an auditor can see which organisation a key operation was for; an org ID is not
// personal data). Credentials come from the AWS default chain: the EC2 instance role through IMDSv2
// on the reference host, or AWS_* variables elsewhere.
//
// The key must be named by its key ARN, not an alias: an alias can be re-pointed, which would
// silently change the key new data keys are wrapped with. KMS automatic rotation keeps the ARN and
// needs no re-wrap. The SDK is loaded on first use, so processes on other providers never load it.

import type { KMSClient, KMSClientConfig } from '@aws-sdk/client-kms';
import { type KekContext, type KekProvider, VaultError, type WrappedDek } from './kek';

/** `arn:aws:kms:eu-west-2:123456789012:key/<uuid>` (also aws-cn and aws-us-gov partitions). */
export const AWS_KMS_KEY_ARN =
  /^arn:aws(?:-cn|-us-gov)?:kms:([a-z]{2}(?:-gov)?-[a-z]+-\d):(\d{12}):key\/(?:mrk-[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export interface AwsKmsKekOptions {
  /** Key ARN of the symmetric KMS key (WEIR_KEK_AWS_KEY_ID). */
  keyArn: string;
  /**
   * Extra SDK client settings, for tests (a recorded `requestHandler`, static credentials) or an
   * endpoint override such as a VPC endpoint. The region always comes from the ARN.
   */
  clientConfig?: Omit<KMSClientConfig, 'region'>;
}

/** Errors that mean "this ciphertext or context is wrong", not "KMS is unreachable". */
const DECRYPT_FAILURES = new Set(['InvalidCiphertextException', 'IncorrectKeyException']);

const encryptionContext = (context: KekContext): Record<string, string> => ({
  'weir:purpose': context.purpose,
  'weir:org': context.orgId,
});

function translate(error: unknown, operation: 'wrap' | 'unwrap'): VaultError {
  const name = error instanceof Error ? error.name : '';
  if (operation === 'unwrap' && DECRYPT_FAILURES.has(name)) {
    return new VaultError('vault_decrypt_failed', 'The wrapped key could not be opened.', {
      cause: error,
    });
  }
  // Access denied, disabled or pending-deletion keys, throttling and network failures: the key is
  // not usable right now. The SDK's messages name the key ARN and request IDs, never key material.
  return new VaultError('vault_unavailable', 'The AWS KMS key could not be used.', {
    cause: error,
  });
}

/** An `aws-kms` provider for the symmetric key `keyArn`. */
export function awsKmsKekProvider(options: AwsKmsKekOptions): KekProvider {
  const match = AWS_KMS_KEY_ARN.exec(options.keyArn);
  if (!match) {
    throw new VaultError(
      'vault_unavailable',
      'WEIR_KEK_AWS_KEY_ID must be the key ARN of a symmetric KMS key, not an alias or key ID.',
    );
  }
  const region = match[1] as string;
  const keyRef = options.keyArn;
  let client: Promise<{ kms: KMSClient; sdk: typeof import('@aws-sdk/client-kms') }> | undefined;

  const connect = () => {
    client ??= import('@aws-sdk/client-kms').then((sdk) => ({
      sdk,
      kms: new sdk.KMSClient({ ...options.clientConfig, region }),
    }));
    client.catch(() => {
      client = undefined;
    });
    return client;
  };

  const provider: KekProvider = {
    id: 'aws-kms',
    keyRef,
    async wrap(dek: Uint8Array, context: KekContext): Promise<WrappedDek> {
      const { kms, sdk } = await connect();
      let result: { CiphertextBlob?: Uint8Array | undefined; KeyId?: string | undefined };
      try {
        result = await kms.send(
          new sdk.EncryptCommand({
            KeyId: keyRef,
            Plaintext: dek,
            EncryptionContext: encryptionContext(context),
            EncryptionAlgorithm: 'SYMMETRIC_DEFAULT',
          }),
        );
      } catch (error) {
        throw translate(error, 'wrap');
      }
      if (!result.CiphertextBlob || result.CiphertextBlob.byteLength === 0) {
        throw new VaultError('vault_unavailable', 'AWS KMS returned no ciphertext.');
      }
      if (result.KeyId !== undefined && result.KeyId !== keyRef) {
        throw new VaultError('vault_unavailable', 'AWS KMS wrapped the key with another key.');
      }
      return { provider: 'aws-kms', keyRef, ciphertext: Uint8Array.from(result.CiphertextBlob) };
    },
    async unwrap(wrapped: WrappedDek, context: KekContext): Promise<Uint8Array> {
      if (wrapped.provider !== 'aws-kms' || wrapped.keyRef !== keyRef) {
        throw new VaultError(
          'vault_decrypt_failed',
          'The secret was sealed with a key this server does not hold.',
        );
      }
      const { kms, sdk } = await connect();
      let result: { Plaintext?: Uint8Array | undefined; KeyId?: string | undefined };
      try {
        result = await kms.send(
          new sdk.DecryptCommand({
            KeyId: keyRef,
            CiphertextBlob: wrapped.ciphertext,
            EncryptionContext: encryptionContext(context),
            EncryptionAlgorithm: 'SYMMETRIC_DEFAULT',
          }),
        );
      } catch (error) {
        throw translate(error, 'unwrap');
      }
      if (result.Plaintext?.byteLength !== 32) {
        throw new VaultError('vault_decrypt_failed', 'The wrapped key is malformed.');
      }
      return Uint8Array.from(result.Plaintext);
    },
    async check(): Promise<void> {
      const probe = new Uint8Array(32);
      globalThis.crypto.getRandomValues(probe);
      const context: KekContext = { orgId: 'org_check', purpose: 'org-dek' };
      const back = await provider.unwrap(await provider.wrap(probe, context), context);
      if (Buffer.compare(Buffer.from(back), Buffer.from(probe)) !== 0) {
        throw new VaultError('vault_unavailable', 'The key-encryption key failed its self-check.');
      }
    },
  };
  return provider;
}
