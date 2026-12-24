// IdP metadata fetch through the SSRF guard (T7.3, D-158, D-168).

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SSO_COPY } from '@weir/schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchIdpMetadata } from './metadata-fetch';

describe('fetchIdpMetadata', () => {
  let server: Server;
  let port = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.writeHead(req.method === 'GET' ? 200 : 405, { 'content-type': 'application/xml' });
      res.end('<EntityDescriptor/>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it.each([
    'https://10.0.0.12:8443/',
    'https://127.0.0.1/metadata',
    'https://[::1]/metadata',
    'https://169.254.169.254/latest/meta-data',
    'https://localhost/metadata',
  ])('refuses %s without making a request', async (url) => {
    await expect(fetchIdpMetadata(url, { allowPrivate: false })).rejects.toMatchObject({
      field: 'metadataUrl',
      message: expect.stringContaining('not a public internet address'),
    });
  });

  it('refuses http, including localhost, in production', async () => {
    await expect(
      fetchIdpMetadata(`http://localhost:${port}/metadata`, { allowPrivate: false }),
    ).rejects.toMatchObject({ field: 'metadataUrl', message: SSO_COPY.metadataUrlInvalid });
  });

  it('refuses a public host name that resolves to an internal address, with the generic error', async () => {
    await expect(
      fetchIdpMetadata('https://idp.example.com/metadata', {
        allowPrivate: false,
        resolve: async () => [{ address: '10.0.0.12', family: 4 }],
      }),
    ).rejects.toMatchObject({ field: 'metadataUrl', message: SSO_COPY.metadataUrlFailed });
  });

  it('fetches from a local IdP with the development flag', async () => {
    await expect(
      fetchIdpMetadata(`http://127.0.0.1:${port}/metadata`, { allowPrivate: true }),
    ).resolves.toBe('<EntityDescriptor/>');
  });
});
