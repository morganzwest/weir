import { describe, expect, it } from 'vitest';
import {
  EgressConfigError,
  extraEgressCaFromEnv,
  isPrivateNetworkAddress,
  parsePrivateEgressHosts,
} from './egress';

describe('private network addresses an allow-listed host may use (D-110)', () => {
  it.each(['10.0.0.5', '172.16.0.1', '172.31.255.254', '192.168.1.20', 'fd12:3456::1', 'fc00::5'])(
    'accepts %s',
    (address) => {
      expect(isPrivateNetworkAddress(address)).toBe(true);
    },
  );

  it.each([
    '127.0.0.1',
    '0.0.0.0',
    '169.254.169.254',
    '100.64.0.1',
    '224.0.0.1',
    '8.8.8.8',
    '::1',
    '::',
    'fe80::1',
    '::ffff:10.0.0.5',
    'ff02::1',
    'not an address',
  ])('refuses %s', (address) => {
    expect(isPrivateNetworkAddress(address)).toBe(false);
  });
});

describe('WEIR_EGRESS_PRIVATE_HOSTS (D-110)', () => {
  it('is empty when unset or blank', () => {
    expect(parsePrivateEgressHosts(undefined).size).toBe(0);
    expect(parsePrivateEgressHosts('  ').size).toBe(0);
  });

  it('reads exact host names, lower-cased, without a trailing dot', () => {
    expect([...parsePrivateEgressHosts(' Stub.Weir.test., erp.internal ,,')]).toEqual([
      'stub.weir.test',
      'erp.internal',
    ]);
  });

  it.each([
    ['*.internal', 'wildcards'],
    ['10.0.0.5', 'an IP address'],
    ['[::1]', 'an IP address'],
    ['localhost', 'localhost'],
    ['api.localhost', 'localhost'],
    ['https://erp.internal', 'a URL'],
    ['erp.internal:8443', 'a port'],
    ['bad_name.internal', 'host name'],
  ])('refuses %s', (value, reason) => {
    expect(() => parsePrivateEgressHosts(value)).toThrow(EgressConfigError);
    expect(() => parsePrivateEgressHosts(value)).toThrow(new RegExp(reason, 'i'));
  });
});

describe('extra certificate authorities for steps (D-212)', () => {
  const cert = (n: number) => `-----BEGIN CERTIFICATE-----\nMII${n}\n-----END CERTIFICATE-----`;

  it('is empty when unset', () => {
    expect(extraEgressCaFromEnv({})).toEqual([]);
    expect(extraEgressCaFromEnv({ WEIR_EGRESS_EXTRA_CA_FILE: '  ' })).toEqual([]);
  });

  it('reads every certificate in the file', () => {
    const read = () => `${cert(1)}\n${cert(2)}\n`;
    expect(extraEgressCaFromEnv({ WEIR_EGRESS_EXTRA_CA_FILE: '/ca.pem' }, read)).toEqual([
      cert(1),
      cert(2),
    ]);
  });

  it('stops on a missing file or one without a certificate', () => {
    const missing = () => {
      throw new Error('ENOENT');
    };
    expect(() => extraEgressCaFromEnv({ WEIR_EGRESS_EXTRA_CA_FILE: '/nope.pem' }, missing)).toThrow(
      /could not be read/,
    );
    expect(() =>
      extraEgressCaFromEnv({ WEIR_EGRESS_EXTRA_CA_FILE: '/key.pem' }, () => 'PRIVATE KEY'),
    ).toThrow(EgressConfigError);
  });
});
