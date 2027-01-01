import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isPublicAddress } from './address';
import { createHttpsTransport, HttpTransportError } from './transport';

describe('public address guard (ADR 0001, D-106)', () => {
  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.5.4',
    '172.31.255.255',
    '192.168.1.1',
    '192.0.2.10',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:8.8.8.8',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fe80::1%eth0',
    'ff02::1',
    '2001:db8::1',
    '2002:a00:1::1',
    '2001:0:4136:e378::1',
    '64:ff9b::a00:1',
    'not an address',
  ])('refuses %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '64:ff9b::808:808'])(
    'allows %s',
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );
});

describe('HTTPS transport (D-106)', () => {
  let server: Server;
  let port: number;
  const seen: {
    method?: string | undefined;
    url?: string | undefined;
    headers: Record<string, unknown>;
    body: string;
  }[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body });
        if (req.url === '/redirect') {
          res.writeHead(302, { location: 'http://169.254.169.254/' }).end();
        } else if (req.url === '/big') {
          res.writeHead(200).end('x'.repeat(2048));
        } else if (req.url === '/cut') {
          res.writeHead(200, { 'content-length': '100' });
          res.write('partial', () => res.destroy());
        } else if (req.url === '/hang-up') {
          res.destroy();
        } else if (req.url === '/slow') {
          setTimeout(() => res.writeHead(200).end('late'), 500);
        } else {
          res
            .writeHead(201, { 'content-type': 'application/json', 'set-cookie': ['a=1', 'b=2'] })
            .end('{"ok":true}');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const local = (options: Parameters<typeof createHttpsTransport>[0] = {}) =>
    createHttpsTransport({
      request: httpRequest,
      scheme: 'http:',
      isAllowedAddress: (address) => address === '127.0.0.1',
      resolve: async () => [{ address: '127.0.0.1', family: 4 }],
      ...options,
    });

  const send = (
    path: string,
    transport = local(),
    init: { body?: string; signal?: AbortSignal } = {},
  ) =>
    transport.send({
      method: 'POST',
      url: new URL(`http://service.example:${port}${path}`),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'run_1:n2:1' },
      ...(init.body === undefined ? {} : { body: init.body }),
      signal: init.signal ?? new AbortController().signal,
    });

  async function failure(promise: Promise<unknown>): Promise<HttpTransportError> {
    try {
      await promise;
    } catch (error) {
      if (error instanceof HttpTransportError) return error;
      throw error;
    }
    throw new Error('Expected the request to fail.');
  }

  it('sends the method, path, headers and body, and connects to the checked address', async () => {
    const response = await send('/v1/refunds?x=1', local(), { body: '{"amount":90}' });
    expect(response).toEqual({
      status: 201,
      headers: expect.objectContaining({
        'content-type': 'application/json',
        'set-cookie': 'a=1, b=2',
      }),
      body: '{"ok":true}',
    });
    const last = seen.at(-1);
    expect(last).toMatchObject({ method: 'POST', url: '/v1/refunds?x=1', body: '{"amount":90}' });
    expect(last?.headers).toMatchObject({
      'idempotency-key': 'run_1:n2:1',
      'content-length': '13',
      host: `service.example:${port}`,
    });
  });

  it('refuses names that resolve to a private address, and private literals', async () => {
    const privateDns = local({
      isAllowedAddress: isPublicAddress,
      resolve: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ],
    });
    expect((await failure(send('/', privateDns))).code).toBe('blocked_address');
    const literal = createHttpsTransport();
    const error = await failure(
      literal.send({
        method: 'GET',
        url: new URL('https://169.254.169.254/latest/meta-data/'),
        headers: {},
        signal: new AbortController().signal,
      }),
    );
    expect(error.code).toBe('blocked_address');
    expect(
      (
        await failure(
          literal.send({
            method: 'GET',
            url: new URL('https://[::1]/'),
            headers: {},
            signal: new AbortController().signal,
          }),
        )
      ).code,
    ).toBe('blocked_address');
  });

  it('lets only operator-listed names use private network addresses (D-110)', async () => {
    const sendTo = (host: string, addresses: string[], privateHosts: ReadonlySet<string>) =>
      createHttpsTransport({
        request: httpRequest,
        scheme: 'http:',
        privateHosts,
        connectTimeoutMs: 300,
        resolve: async () => addresses.map((address) => ({ address, family: 4 })),
      }).send({
        method: 'GET',
        url: new URL(`http://${host}:${port}/listed`),
        headers: {},
        signal: new AbortController().signal,
      });
    const listed = new Set(['stub.weir.test']);
    // A listed name resolving to a private address is refused only by the connection itself here
    // (nothing listens on 10.0.0.5 in the test), so check the guard's verdict, not the response.
    const allowedError = await failure(sendTo('Stub.Weir.test', ['10.0.0.5'], listed));
    expect(allowedError.code).not.toBe('blocked_address');
    expect((await failure(sendTo('other.weir.test', ['10.0.0.5'], listed))).code).toBe(
      'blocked_address',
    );
    for (const address of ['127.0.0.1', '169.254.169.254', '100.64.0.1']) {
      expect((await failure(sendTo('stub.weir.test', [address], listed))).code).toBe(
        'blocked_address',
      );
    }
    expect((await failure(sendTo('stub.weir.test', ['10.0.0.5'], new Set()))).code).toBe(
      'blocked_address',
    );
  }, 15_000);

  it('refuses plain http in production and reports unresolvable names', async () => {
    const transport = createHttpsTransport();
    expect(
      (
        await failure(
          transport.send({
            method: 'GET',
            url: new URL('http://api.example.com/'),
            headers: {},
            signal: new AbortController().signal,
          }),
        )
      ).code,
    ).toBe('unsupported_scheme');
    const noDns = local({
      resolve: async () => {
        throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
      },
    });
    expect(await failure(send('/', noDns))).toMatchObject({ code: 'dns', maybeApplied: false });
  });

  it('does not follow redirects', async () => {
    const response = await send('/redirect');
    expect(response.status).toBe(302);
    expect(seen.filter((s) => s.url === '/redirect')).toHaveLength(1);
  });

  it('caps the response size and the time', async () => {
    expect((await failure(send('/big', local({ maxResponseBytes: 1024 })))).code).toBe('too_large');
    const error = await failure(send('/slow', local({ requestTimeoutMs: 100 })));
    expect(error.code).toBe('timeout');
    expect(error.message).toBe('The service did not answer within 0 s.');
    expect(error.maybeApplied).toBe(true);
  });

  it('says that a request whose answer was lost may have reached the service (ADR 0007)', async () => {
    expect(await failure(send('/cut'))).toMatchObject({
      code: 'network',
      message: 'The response was cut off.',
      maybeApplied: true,
    });
    expect(await failure(send('/hang-up'))).toMatchObject({ code: 'network', maybeApplied: true });
  });

  it('says that a request never reached the service when TLS failed before it (ADR 0007)', async () => {
    const error = await failure(
      createHttpsTransport({
        isAllowedAddress: (address) => address === '127.0.0.1',
        resolve: async () => [{ address: '127.0.0.1', family: 4 }],
      }).send({
        method: 'POST',
        // The test server speaks plain HTTP, so the connection opens and the handshake fails.
        url: new URL(`https://service.example:${port}/`),
        headers: {},
        signal: new AbortController().signal,
      }),
    );
    expect(error).toMatchObject({ code: 'network', maybeApplied: false });
  });

  it('stops when the step is aborted', async () => {
    const controller = new AbortController();
    const pending = send('/slow', local(), { signal: controller.signal });
    controller.abort();
    expect((await failure(pending)).code).toBe('aborted');
    const already = new AbortController();
    already.abort();
    expect((await failure(send('/', local(), { signal: already.signal }))).code).toBe('aborted');
  });

  it('reports refused connections as network errors', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const closedPort = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const error = await failure(
      local().send({
        method: 'GET',
        url: new URL(`http://service.example:${closedPort}/`),
        headers: {},
        signal: new AbortController().signal,
      }),
    );
    expect(error).toMatchObject({ code: 'network', maybeApplied: false });
  });
});
