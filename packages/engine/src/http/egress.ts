// Operator allow-list for private-network egress (D-110). By default HTTP steps and weir.fetch
// reach public unicast addresses only (D-106). An operator may name exact host names, in
// WEIR_EGRESS_PRIVATE_HOSTS, that may also resolve to RFC 1918 or IPv6 unique local addresses:
// a self-hosted ERP behind the firewall, or the local HTTPS stub of the Phase 2 demo. Loopback,
// link-local (the cloud metadata service), CGNAT, multicast and every other special range stay
// blocked even for listed names, and IP literals cannot be listed.

import { readFileSync } from 'node:fs';
import { BlockList, isIP, isIPv4, isIPv6 } from 'node:net';

const privateV4 = new BlockList();
for (const [network, prefix] of [
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const) {
  privateV4.addSubnet(network, prefix, 'ipv4');
}
const privateV6 = new BlockList();
privateV6.addSubnet('fc00::', 7, 'ipv6');

/** True for RFC 1918 IPv4 and fc00::/7 unique local IPv6 addresses, and nothing else. */
export function isPrivateNetworkAddress(address: string): boolean {
  if (isIPv4(address)) return privateV4.check(address, 'ipv4');
  if (isIPv6(address)) {
    const bare = address.split('%')[0] ?? '';
    return isIPv6(bare) && privateV6.check(bare, 'ipv6');
  }
  return false;
}

/** The environment value is malformed; the message names the entry, never other settings. */
export class EgressConfigError extends Error {
  override readonly name = 'EgressConfigError';
}

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function checkedHost(raw: string): string {
  const host = raw.toLowerCase().replace(/\.$/, '');
  const refuse = (why: string) =>
    new EgressConfigError(`WEIR_EGRESS_PRIVATE_HOSTS: "${raw}" ${why}.`);
  if (host.includes('*')) throw refuse('uses wildcards; list exact host names');
  if (host.includes('://') || host.includes('/')) throw refuse('is a URL; list host names only');
  if (isIP(host) || isIP(host.replace(/^\[(.*)\]$/, '$1'))) {
    throw refuse('is an IP address; list host names only');
  }
  if (host.includes(':')) throw refuse('has a port; list host names only');
  if (host === 'localhost' || host.endsWith('.localhost')) {
    throw refuse('names localhost, which stays blocked');
  }
  if (host.length > 253 || !host.split('.').every((label) => LABEL.test(label))) {
    throw refuse('is not a valid host name');
  }
  return host;
}

/** Parses WEIR_EGRESS_PRIVATE_HOSTS (comma-separated host names). Throws EgressConfigError. */
export function parsePrivateEgressHosts(value: string | undefined): ReadonlySet<string> {
  const hosts = new Set<string>();
  for (const entry of (value ?? '').split(',')) {
    const trimmed = entry.trim();
    if (trimmed) hosts.add(checkedHost(trimmed));
  }
  return hosts;
}

/** The allow-list configured in the environment (empty when unset). */
export function privateEgressHostsFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReadonlySet<string> {
  return parsePrivateEgressHosts(env.WEIR_EGRESS_PRIVATE_HOSTS);
}

/**
 * D-212: extra certificate authorities HTTP steps and weir.fetch trust, on top of the public
 * roots, from WEIR_EGRESS_EXTRA_CA_FILE (one PEM file, which may hold several certificates). For a
 * self-hosted system with its own CA, or a local demo stub. NODE_EXTRA_CA_CERTS cannot do this in
 * development: Node reads it before --env-file loads .env.
 */
export function extraEgressCaFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  read: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): string[] {
  const path = env.WEIR_EGRESS_EXTRA_CA_FILE?.trim();
  if (!path) return [];
  let pem: string;
  try {
    pem = read(path);
  } catch (error) {
    throw new EgressConfigError(`WEIR_EGRESS_EXTRA_CA_FILE: ${path} could not be read.`, {
      cause: error,
    });
  }
  const certificates = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (!certificates) {
    throw new EgressConfigError(`WEIR_EGRESS_EXTRA_CA_FILE: ${path} holds no PEM certificate.`);
  }
  return certificates;
}
