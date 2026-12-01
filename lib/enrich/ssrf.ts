import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { BlockList, isIP } from "node:net";

/**
 * SSRF guard (D4). Any outbound request built from untrusted input (lead
 * domains, redirect targets, webhook URLs) must pass:
 *   1. validateUrl()   - static checks on the URL itself
 *   2. guardedLookup() - runs INSIDE the socket connect, so the IP we validate
 *                        is the exact IP we connect to (no DNS-rebinding gap).
 */

// Separate lists per family: Node's BlockList also matches IPv4 addresses
// against IPv6 rules, so ::ffff:0:0/96 in a shared list would block ALL IPv4.
const blockedV4 = new BlockList();
const blockedV6 = new BlockList();
// IPv4: "this network", private, CGNAT, loopback, link-local (incl. cloud
// metadata 169.254.169.254), IETF/TEST-NETs, 6to4 relay, benchmarking,
// multicast, reserved + broadcast.
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blockedV4.addSubnet(net, prefix, "ipv4");
// IPv6: unspecified, loopback, IPv4-mapped, NAT64, discard, Teredo,
// documentation, 6to4, unique-local, link-local, site-local, multicast.
for (const [net, prefix] of [
  ["::", 128], ["::1", 128], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48],
  ["100::", 64], ["2001::", 32], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7],
  ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) blockedV6.addSubnet(net, prefix, "ipv6");

const globalUnicastV6 = new BlockList();
globalUnicastV6.addSubnet("2000::", 3, "ipv6");

export function isBlockedIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return blockedV4.check(ip, "ipv4");
  if (family === 6) {
    // Allow-list style: only global unicast (2000::/3), minus blocked ranges.
    return !globalUnicastV6.check(ip, "ipv6") || blockedV6.check(ip, "ipv6");
  }
  return true; // not an IP at all
}

const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const ALLOWED_PORTS = new Set(["", "80", "443"]);

export class SsrfError extends Error {
  code = "ESSRF_BLOCKED";
}

/** Static URL checks. Throws SsrfError with a human-readable reason. */
export function validateUrl(raw: string | URL): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfError("invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SsrfError(`protocol ${url.protocol} not allowed`);
  }
  if (url.username || url.password) throw new SsrfError("credentials in URL not allowed");
  if (!ALLOWED_PORTS.has(url.port)) throw new SsrfError(`port ${url.port} not allowed`);
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (isIP(host)) throw new SsrfError("IP address hosts not allowed");
  if (!HOST_RE.test(host)) throw new SsrfError(`invalid hostname ${host}`);
  return url;
}

type LookupFn = typeof dnsLookup;
type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/**
 * Drop-in replacement for dns.lookup used by the socket connect. Resolves ALL
 * addresses and rejects the host if ANY is restricted (an attacker can't hide
 * 127.0.0.1 behind a public IP in the same answer). The connection then uses
 * only the addresses validated here; Host header and TLS SNI/cert checks still
 * use the original hostname.
 */
export function makeGuardedLookup(resolve: LookupFn = dnsLookup) {
  return function guardedLookup(
    hostname: string,
    options: { all?: boolean; family?: number | string } | number | null | undefined,
    callback: LookupCallback,
  ): void {
    const opts = typeof options === "object" && options ? options : {};
    resolve(hostname, { all: true, family: opts.family as 0 | 4 | 6 | undefined }, (err, addresses) => {
      if (err) return callback(err, []);
      const list = addresses as LookupAddress[];
      const bad = list.find((a) => isBlockedIp(a.address));
      if (list.length === 0 || bad) {
        const e = new SsrfError(
          bad ? `${hostname} resolves to restricted address ${bad.address}` : `${hostname} has no addresses`,
        ) as SsrfError & NodeJS.ErrnoException;
        return callback(e, []);
      }
      if (opts.all) return callback(null, list);
      callback(null, list[0].address, list[0].family);
    });
  };
}

export const guardedLookup = makeGuardedLookup();
