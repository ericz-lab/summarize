// Which links the server may hand to a tool that fetches them. The app runs next to other services
// on the same machine, so a person's link must not reach loopback, link-local or private
// addresses unless the owner turned that on (setting `allowPrivate`).
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { AppError } from "./errors.ts";

/** Parses and normalises a pasted link: http(s) only, no credentials. Throws AppError. */
export function parseLink(raw: string): URL {
  const text = raw.trim();
  if (!text) throw new AppError("no_input");
  if (text.length > 4000) throw new AppError("bad_url");
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
  } catch {
    throw new AppError("bad_url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new AppError("url_scheme");
  if (url.username || url.password) throw new AppError("bad_url");
  if (!url.hostname) throw new AppError("bad_url");
  return url;
}

function v4(parts: number[]): boolean {
  const [a, b] = parts;
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && parts[2] === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** True for an address that is not on the public internet. */
export function isPrivateAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return v4(address.split(".").map(Number));
  if (kind !== 6) return true;
  const a = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (a === "::" || a === "::1") return true;
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return v4(mapped[1].split(".").map(Number));
  const hexMapped = a.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1], 16), lo = parseInt(hexMapped[2], 16);
    return v4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  }
  const first = parseInt(a.split(":")[0] || "0", 16);
  return (
    (first & 0xfe00) === 0xfc00 || // fc00::/7 unique local
    (first & 0xffc0) === 0xfe80 || // fe80::/10 link-local
    (first & 0xff00) === 0xff00 || // multicast
    a.startsWith("64:ff9b:") || a.startsWith("2001:db8:")
  );
}

const LOCAL_NAMES = /(^|\.)(localhost|local|home\.arpa|internal|lan)$/i;

export type Resolver = (host: string) => Promise<string[]>;
const systemResolver: Resolver = async (host) => (await lookup(host, { all: true, verbatim: true })).map((r) => r.address);

/**
 * Refuses a link whose host is, or resolves to, a non-public address, unless `allowPrivate`.
 * The tool resolves the name again when it fetches; this check stops the plain cases (a typed
 * 127.0.0.1, a LAN name), not a hostile DNS server that answers differently the second time.
 */
export async function checkLinkTarget(url: URL, allowPrivate: boolean, resolve: Resolver = systemResolver): Promise<void> {
  if (allowPrivate) return;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new AppError("private_address");
    return;
  }
  if (LOCAL_NAMES.test(host) || !host.includes(".")) throw new AppError("private_address");
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    throw new AppError("dns_failed");
  }
  if (!addresses.length) throw new AppError("dns_failed");
  if (addresses.some(isPrivateAddress)) throw new AppError("private_address");
}
