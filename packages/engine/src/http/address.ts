// Which IP addresses an HTTP step may connect to (ADR 0001 consequences, D-106): public unicast only.
// Refuses loopback, private, shared (CGNAT), link-local (including the cloud metadata address
// 169.254.169.254), multicast, reserved, benchmarking and documentation ranges, and the IPv6 forms
// that embed or translate to IPv4 (mapped, NAT64, 6to4, Teredo). IPv6 must be global unicast
// (2000::/3). This keeps steps away from the Compose networks, the host and the metadata service.

import { BlockList, isIPv4, isIPv6 } from 'node:net';

const blockedV4 = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockedV4.addSubnet(network, prefix, 'ipv4');
}

const blockedV6 = new BlockList();
for (const [network, prefix] of [
  // Inside 2000::/3 but not reachable public unicast.
  ['2001::', 23], // IETF protocol assignments, including Teredo 2001::/32
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4: embeds an IPv4 address
  ['3fff::', 20], // documentation (RFC 9637)
] as const) {
  blockedV6.addSubnet(network, prefix, 'ipv6');
}

/** Expands an IPv6 address (any textual form, optional zone) into 16 bytes, or null. */
function ipv6Bytes(address: string): Uint8Array | null {
  let text = address.split('%')[0] ?? '';
  const bytes = new Uint8Array(16);
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  let tail: number[] = [];
  if (dotted?.[1]) {
    if (!isIPv4(dotted[1])) return null;
    tail = dotted[1].split('.').map(Number);
    text = `${text.slice(0, -dotted[1].length)}0:0`;
  }
  const [head = '', rest] = text.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = rest === undefined || rest === '' ? [] : rest.split(':');
  const missing = 8 - left.length - right.length;
  if (rest === undefined ? left.length !== 8 : missing < 1) return null;
  const groups = [...left, ...Array<string>(rest === undefined ? 0 : missing).fill('0'), ...right];
  for (const [i, group] of groups.entries()) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    const value = Number.parseInt(group, 16);
    bytes[i * 2] = value >> 8;
    bytes[i * 2 + 1] = value & 0xff;
  }
  if (tail.length === 4) bytes.set(tail, 12);
  return bytes;
}

const v4Text = (bytes: Uint8Array, offset: number) =>
  `${bytes[offset]}.${bytes[offset + 1]}.${bytes[offset + 2]}.${bytes[offset + 3]}`;

/** True when an HTTP step may connect to `address` (an IPv4 or IPv6 literal). */
export function isPublicAddress(address: string): boolean {
  if (isIPv4(address)) return !blockedV4.check(address, 'ipv4');
  if (!isIPv6(address)) return false;
  const bytes = ipv6Bytes(address);
  if (!bytes) return false;
  const first = bytes[0] ?? 0;
  // NAT64 well-known prefix 64:ff9b::/96 translates to the embedded IPv4 address.
  const nat64 =
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    bytes.subarray(4, 12).every((b) => b === 0);
  if (nat64) return isPublicAddress(v4Text(bytes, 12));
  // Global unicast is 2000::/3; everything else (::, ::1, mapped, fc00::/7, fe80::/10, ff00::/8...)
  // is refused.
  if ((first & 0xe0) !== 0x20) return false;
  return !blockedV6.check(address.split('%')[0] ?? '', 'ipv6');
}
