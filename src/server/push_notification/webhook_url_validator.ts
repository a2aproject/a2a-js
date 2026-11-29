import { RequestMalformedError } from '../../errors/index.js';

export interface ResolvedAddress {
  address: string;
  family: number;
}

export interface ValidatedWebhookUrl {
  /** The parsed webhook URL. */
  url: URL;
  /** Resolved IP addresses validated for the hostname, or the literal IP. */
  resolvedAddresses: ResolvedAddress[];
}

export interface WebhookUrlValidationOptions {
  /**
   * Allow private, loopback, and link-local IP addresses and hostnames
   * (e.g. `localhost`, `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`,
   * `192.168.0.0/16`, `169.254.0.0/16`, `::1`, `fc00::/7`, `fe80::/10`).
   * Defaults to `false` per A2A spec §13.2.
   */
  allowPrivateNetworks?: boolean;
  /**
   * Allow non-HTTPS `http:` URLs. Defaults to `true` (both `http:` and
   * `https:` are allowed). Set to `false` to require `https:` only.
   */
  allowHttp?: boolean;
  /**
   * Explicit allowlist of hostnames (e.g. `'localhost'`, `'*.internal.example.com'`)
   * or CIDR ranges / IP literals (e.g. `'10.0.0.0/8'`, `'127.0.0.1'`, `'::1/128'`)
   * that are permitted even when `allowPrivateNetworks` is `false`.
   */
  allowedHosts?: string[];
  /**
   * Custom DNS lookup function used to resolve hostnames to IP addresses
   * for SSRF validation. Defaults to Node's `dns.lookup(hostname, { all: true })`
   * when available.
   */
  dnsLookup?: (hostname: string) => Promise<ResolvedAddress[]>;
}

export type WebhookUrlValidator = (
  url: string
) => Promise<ValidatedWebhookUrl | void> | ValidatedWebhookUrl | void;

const BLOCKED_HOSTNAMES = new Set(['localhost', 'localhost.localdomain']);
const BLOCKED_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.internal'];

function parseIpv4(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function ipv4InCidr(ipValue: number, base: number, prefix: number): boolean {
  if (prefix === 0) return true;
  const mask = (~0 << (32 - prefix)) >>> 0;
  return (ipValue & mask) === (base & mask);
}

const BLOCKED_IPV4_CIDRS: Array<[number, number]> = [
  [parseIpv4('0.0.0.0')!, 8], // "This" network
  [parseIpv4('10.0.0.0')!, 8], // RFC 1918 private
  [parseIpv4('100.64.0.0')!, 10], // RFC 6598 CGNAT
  [parseIpv4('127.0.0.0')!, 8], // Loopback
  [parseIpv4('169.254.0.0')!, 16], // Link-local / cloud metadata
  [parseIpv4('172.16.0.0')!, 12], // RFC 1918 private
  [parseIpv4('192.0.0.0')!, 24], // IETF protocol assignments
  [parseIpv4('192.168.0.0')!, 16], // RFC 1918 private
  [parseIpv4('198.18.0.0')!, 15], // Benchmarking
  [parseIpv4('224.0.0.0')!, 4], // Multicast
  [parseIpv4('240.0.0.0')!, 4], // Reserved / broadcast
];

function isBlockedIpv4(ipValue: number): boolean {
  return BLOCKED_IPV4_CIDRS.some(([base, prefix]) => ipv4InCidr(ipValue, base, prefix));
}

function stripIpv6BracketsAndZone(host: string): string {
  let clean = host.trim();
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1);
  }
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1) {
    clean = clean.slice(0, zoneIdx);
  }
  return clean.toLowerCase();
}

function parseIpv6(rawIp: string): bigint | null {
  const ip = stripIpv6BracketsAndZone(rawIp);
  if (!ip.includes(':')) return null;

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.includes('.')) {
        // Embedded IPv4 only allowed in the final position
        if (i !== tokens.length - 1) return null;
        const ipv4 = parseIpv4(token);
        if (ipv4 === null) return null;
        groups.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
        groups.push(parseInt(token, 16));
      }
    }
    return groups;
  };

  const left = parseGroups(doubleColonParts[0]);
  if (left === null) return null;

  let allGroups: number[];
  if (doubleColonParts.length === 2) {
    const right = parseGroups(doubleColonParts[1]);
    if (right === null) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    allGroups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return null;
    allGroups = left;
  }

  let result = 0n;
  for (const g of allGroups) {
    result = (result << 16n) | BigInt(g);
  }
  return result;
}

function ipv6InCidr(ipValue: bigint, base: bigint, prefix: number): boolean {
  if (prefix === 0) return true;
  const shift = BigInt(128 - prefix);
  return ipValue >> shift === base >> shift;
}

const IPV4_MAPPED_PREFIX = 0xffff00000000n;

function isBlockedIpv6(ipValue: bigint): boolean {
  // Unspecified ::/128 and loopback ::1/128
  if (ipValue === 0n || ipValue === 1n) return true;
  // IPv4-mapped ::ffff:0:0/96 -> validate embedded IPv4
  if (ipv6InCidr(ipValue, IPV4_MAPPED_PREFIX, 96)) {
    const embeddedIpv4 = Number(ipValue & 0xffffffffn);
    return isBlockedIpv4(embeddedIpv4);
  }
  // Discard prefix 100::/64
  if (ipv6InCidr(ipValue, 0x0100n << 112n, 64)) return true;
  // NAT64 local-use 64:ff9b:1::/48
  if (ipv6InCidr(ipValue, 0x0064ff9b0001n << 80n, 48)) return true;
  // Unique local fc00::/7
  if (ipv6InCidr(ipValue, 0xfc00n << 112n, 7)) return true;
  // Link-local fe80::/10
  if (ipv6InCidr(ipValue, 0xfe80n << 112n, 10)) return true;
  // Multicast ff00::/8
  if (ipv6InCidr(ipValue, 0xff00n << 112n, 8)) return true;
  return false;
}

function isBlockedIp(ip: string): boolean {
  const ipv4 = parseIpv4(ip);
  if (ipv4 !== null) {
    return isBlockedIpv4(ipv4);
  }
  const ipv6 = parseIpv6(ip);
  if (ipv6 !== null) {
    return isBlockedIpv6(ipv6);
  }
  return false;
}

function isBlockedHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/, '');
  if (BLOCKED_HOSTNAMES.has(normalized)) return true;
  return BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function matchesAllowedEntry(target: string, entry: string): boolean {
  const cleanEntry = entry.trim().toLowerCase();
  if (!cleanEntry) return false;

  // CIDR match
  const slashIdx = cleanEntry.indexOf('/');
  if (slashIdx !== -1) {
    const baseStr = cleanEntry.slice(0, slashIdx);
    const prefix = Number(cleanEntry.slice(slashIdx + 1));
    if (!Number.isInteger(prefix) || prefix < 0) return false;

    const targetV4 = parseIpv4(target);
    const baseV4 = parseIpv4(baseStr);
    if (targetV4 !== null && baseV4 !== null && prefix <= 32) {
      return ipv4InCidr(targetV4, baseV4, prefix);
    }

    const targetV6 = parseIpv6(target);
    const baseV6 = parseIpv6(baseStr);
    if (targetV6 !== null && baseV6 !== null && prefix <= 128) {
      return ipv6InCidr(targetV6, baseV6, prefix);
    }
    return false;
  }

  // Wildcard subdomain match: *.example.com
  if (cleanEntry.startsWith('*.')) {
    const suffix = cleanEntry.slice(1); // '.example.com'
    return target.endsWith(suffix) && target.length > suffix.length;
  }

  // Exact IPv6 match (normalized)
  const targetV6 = parseIpv6(target);
  const entryV6 = parseIpv6(cleanEntry);
  if (targetV6 !== null && entryV6 !== null) {
    return targetV6 === entryV6;
  }

  return target === cleanEntry.replace(/\.+$/, '');
}

function isAllowlisted(target: string, allowedHosts?: string[]): boolean {
  if (!allowedHosts || allowedHosts.length === 0) return false;
  const normalized = stripIpv6BracketsAndZone(target).replace(/\.+$/, '');
  return allowedHosts.some((entry) => matchesAllowedEntry(normalized, entry));
}

async function defaultDnsLookup(hostname: string): Promise<ResolvedAddress[]> {
  try {
    // Load dynamically via a variable specifier so workers-safe neutral bundles
    // do not emit a static dependency on Node's dns/promises built-in.
    const dnsModule = 'node:dns/promises';
    const dns = (await import(/* @vite-ignore */ dnsModule)) as {
      lookup: (host: string, options: { all: true }) => Promise<ResolvedAddress[]>;
    };
    const results = await dns.lookup(hostname, { all: true });
    return results.map((r) => ({ address: r.address, family: r.family }));
  } catch (err) {
    const code = (err as { code?: string })?.code;
    // If node:dns/promises is unavailable (e.g. edge runtimes) or the domain
    // cannot be resolved (e.g. RFC 2606 .test/.example in offline tests),
    // skip DNS blocking; fetch itself will fail if the host is unreachable.
    if (
      code === 'ENOTFOUND' ||
      code === 'EAI_AGAIN' ||
      code === 'ERR_MODULE_NOT_FOUND' ||
      code === 'MODULE_NOT_FOUND'
    ) {
      return [];
    }
    throw err;
  }
}

/**
 * Validates a push-notification webhook URL against SSRF risks per A2A spec §13.2.
 * Throws {@link RequestMalformedError} when the URL is malformed, uses a disallowed
 * scheme, or targets a private/loopback/link-local address (unless allowlisted).
 */
export async function validateWebhookUrl(
  rawUrl: string,
  options: WebhookUrlValidationOptions = {}
): Promise<ValidatedWebhookUrl> {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new RequestMalformedError('Push notification webhook URL must be a non-empty string.');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new RequestMalformedError(`Invalid push notification webhook URL: ${rawUrl}`);
  }

  const allowHttp = options.allowHttp ?? true;
  const allowedProtocols = allowHttp ? ['https:', 'http:'] : ['https:'];
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new RequestMalformedError(
      `Disallowed push notification webhook URL scheme '${parsed.protocol}'. Allowed: ${allowedProtocols.join(', ')}.`
    );
  }

  if (!parsed.hostname) {
    throw new RequestMalformedError(`Invalid push notification webhook URL: ${rawUrl}`);
  }

  const allowPrivate = options.allowPrivateNetworks ?? false;
  if (allowPrivate) {
    return { url: parsed, resolvedAddresses: [] };
  }

  const rawHost = stripIpv6BracketsAndZone(parsed.hostname).replace(/\.+$/, '');
  if (isAllowlisted(rawHost, options.allowedHosts)) {
    return { url: parsed, resolvedAddresses: [] };
  }

  // IP literal check
  const ipv4Literal = parseIpv4(rawHost);
  if (ipv4Literal !== null) {
    if (isBlockedIpv4(ipv4Literal)) {
      throw new RequestMalformedError(
        `Push notification webhook URL targets a disallowed IP address: ${rawHost}`
      );
    }
    return { url: parsed, resolvedAddresses: [{ address: rawHost, family: 4 }] };
  }

  const ipv6Literal = parseIpv6(rawHost);
  if (ipv6Literal !== null) {
    if (isBlockedIpv6(ipv6Literal)) {
      throw new RequestMalformedError(
        `Push notification webhook URL targets a disallowed IPv6 address: ${rawHost}`
      );
    }
    return { url: parsed, resolvedAddresses: [{ address: rawHost, family: 6 }] };
  }

  // Hostname check
  if (isBlockedHostname(rawHost)) {
    throw new RequestMalformedError(
      `Push notification webhook URL targets a disallowed hostname: ${rawHost}`
    );
  }

  // DNS resolution check
  const lookup = options.dnsLookup ?? defaultDnsLookup;
  let resolved: ResolvedAddress[] = [];
  try {
    resolved = await lookup(rawHost);
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
      return { url: parsed, resolvedAddresses: [] };
    }
    throw err;
  }

  for (const entry of resolved) {
    if (isBlockedIp(entry.address) && !isAllowlisted(entry.address, options.allowedHosts)) {
      throw new RequestMalformedError(
        `Push notification webhook URL hostname '${rawHost}' resolved to a disallowed IP address: ${entry.address}`
      );
    }
  }

  return { url: parsed, resolvedAddresses: resolved };
}

/**
 * Creates a reusable {@link WebhookUrlValidator} bound to the given options.
 */
export function createWebhookUrlValidator(
  options: WebhookUrlValidationOptions = {}
): WebhookUrlValidator {
  return (url: string) => validateWebhookUrl(url, options);
}
