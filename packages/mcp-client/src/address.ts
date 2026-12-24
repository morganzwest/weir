// Which IP addresses an MCP connection may reach (T7.10, SSRF guard). Same rules as HTTP steps
// (packages/engine/src/http/address.ts, D-106): public unicast only by default. With the explicit
// development flag (WEIR_MCP_ALLOW_PRIVATE=true) loopback and private network addresses are also
// allowed, so a stub server on the developer's machine or the Compose network can be connected;
// link-local (the cloud metadata service 169.254.169.254, fe80::/10), multicast, unspecified and
// the other special ranges stay blocked even then.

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
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  blockedV6.addSubnet(network, prefix, 'ipv6');
}

/** Reachable with the development flag only: loopback and private networks. */
const devV4 = new BlockList();
for (const [network, prefix] of [
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const) {
  devV4.addSubnet(network, prefix, 'ipv4');
}
const devV6 = new BlockList();
devV6.addSubnet('fc00::', 7, 'ipv6');
devV6.addAddress('::1', 'ipv6');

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

const isMapped = (bytes: Uint8Array) =>
  bytes.subarray(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff;

/** True for public unicast addresses (IPv4 or IPv6 literal). */
export function isPublicAddress(address: string): boolean {
  if (isIPv4(address)) return !blockedV4.check(address, 'ipv4');
  if (!isIPv6(address)) return false;
  const bytes = ipv6Bytes(address);
  if (!bytes) return false;
  const first = bytes[0] ?? 0;
  const nat64 =
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    bytes.subarray(4, 12).every((b) => b === 0);
  if (nat64) return isPublicAddress(v4Text(bytes, 12));
  if ((first & 0xe0) !== 0x20) return false;
  return !blockedV6.check(address.split('%')[0] ?? '', 'ipv6');
}

/**
 * True when an MCP connection may connect to `address`. `allowPrivate` is the development flag:
 * it adds loopback and private networks (IPv4-mapped forms included), never link-local.
 */
export function isAllowedMcpAddress(address: string, allowPrivate: boolean): boolean {
  if (isPublicAddress(address)) return true;
  if (!allowPrivate) return false;
  if (isIPv4(address)) return devV4.check(address, 'ipv4');
  if (!isIPv6(address)) return false;
  const bytes = ipv6Bytes(address);
  if (!bytes) return false;
  if (isMapped(bytes)) return devV4.check(v4Text(bytes, 12), 'ipv4');
  return devV6.check(address.split('%')[0] ?? '', 'ipv6');
}
