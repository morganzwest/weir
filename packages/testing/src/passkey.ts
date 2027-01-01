// A software passkey for tests (FR-11): an ES256 key pair that answers a WebAuthn authentication
// challenge with user verification, as a platform authenticator does. Test-only; the browser specs
// use Chromium's virtual authenticator instead.

import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

export interface TestPasskey {
  /** Base64url credential ID, as browsers send it. */
  credentialId: string;
  /** The COSE public key in base64, as the passkeys table stores it. */
  publicKey: string;
  /** The browser's answer to an authentication challenge. */
  answer: (challenge: string) => Record<string, unknown>;
}

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest();

export function createTestPasskey(options: { rpId: string; origin: string }): TestPasskey {
  const credentialId = randomBytes(16).toString('base64url');
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  // COSE_Key as a CBOR map: kty EC2 (1: 2), alg ES256 (3: -7), crv P-256 (-1: 1), x (-2), y (-3).
  const cose = Buffer.concat([
    Buffer.from('a5010203262001215820', 'hex'),
    Buffer.from(jwk.x ?? '', 'base64url'),
    Buffer.from('225820', 'hex'),
    Buffer.from(jwk.y ?? '', 'base64url'),
  ]);
  return {
    credentialId,
    publicKey: cose.toString('base64'),
    answer(challenge) {
      const clientData = Buffer.from(
        JSON.stringify({ type: 'webauthn.get', challenge, origin: options.origin }),
      );
      // Flags: user present and user verified. The signature counter stays 0, as synced passkeys do.
      const authenticatorData = Buffer.concat([
        sha256(options.rpId),
        Buffer.from([0x05]),
        Buffer.alloc(4),
      ]);
      const signature = sign(
        'sha256',
        Buffer.concat([authenticatorData, sha256(clientData)]),
        privateKey,
      );
      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        clientExtensionResults: {},
        response: {
          clientDataJSON: clientData.toString('base64url'),
          authenticatorData: authenticatorData.toString('base64url'),
          signature: signature.toString('base64url'),
        },
      };
    },
  };
}
