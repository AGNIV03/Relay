// Guard for server-side requests to a URL a user supplied (SSRF): only plain
// http(s) URLs without credentials, and (unless explicitly allowed) only hosts
// that resolve to public addresses, so a user can't point the server at
// loopback, the Docker network, the LAN or a cloud metadata endpoint.
import { lookup } from "node:dns/promises";
import { lookup as lookupCb } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";

/** Thrown with a message that is safe to show to the user. */
export class UnsafeUrlError extends Error {}

function ipv4Private(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  return (
    a === 0 || // "this network"
    a === 10 ||
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, incl. cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) || // IETF protocol assignments / documentation
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    a >= 224 // multicast + reserved + broadcast
  );
}

/** True for loopback, private, link-local, unique-local, multicast and other
 *  non-public addresses (IPv4 or IPv6). Unparseable input counts as private. */
export function isPrivateAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "").toLowerCase();
  const kind = isIP(ip);
  if (kind === 4) return ipv4Private(ip);
  if (kind !== 6) return true;
  // IPv4-mapped (::ffff:a.b.c.d or ::ffff:hhhh:hhhh) and NAT64 (64:ff9b::/96).
  const mapped = /^(?:::ffff:|64:ff9b::)(.+)$/.exec(ip);
  if (mapped) {
    const tail = mapped[1];
    if (isIP(tail) === 4) return ipv4Private(tail);
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hex) {
      const hi = parseInt(hex[1], 16);
      const lo = parseInt(hex[2], 16);
      return ipv4Private(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return true;
  }
  if (ip === "::" || ip === "::1") return true;
  const first = parseInt(ip.split(":")[0] || "0", 16);
  return (
    (first & 0xfe00) === 0xfc00 || // fc00::/7 unique local
    (first & 0xffc0) === 0xfe80 || // fe80::/10 link-local
    (first & 0xff00) === 0xff00 // ff00::/8 multicast
  );
}

/**
 * Parse + normalise a user-supplied base URL (no trailing slash, no query or
 * fragment). Throws UnsafeUrlError for anything but http(s) without credentials.
 * Does not resolve DNS: call assertResolvesPublic before each request.
 */
export function parseBaseUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new UnsafeUrlError("That isn't a valid URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new UnsafeUrlError("The URL must start with http:// or https://");
  }
  if (u.username || u.password) throw new UnsafeUrlError("The URL must not contain a username or password");
  u.search = "";
  u.hash = "";
  u.pathname = u.pathname.replace(/\/+$/, "");
  return u;
}

/** Throws UnsafeUrlError unless every address the host resolves to is public. */
export async function assertResolvesPublic(u: URL): Promise<void> {
  const host = u.hostname.replace(/^\[|\]$/g, "");
  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await lookup(host, { all: true })).map((a) => a.address);
    } catch {
      throw new UnsafeUrlError("That server's address could not be found");
    }
  }
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new UnsafeUrlError("That address is on a private network, which only an admin may use");
  }
}

// ---- Requests pinned to a vetted address -------------------------------------
// Checking a host name and then handing the URL to fetch() resolves it twice: a
// DNS server could answer "public" for the check and "127.0.0.1" for the request
// (DNS rebinding). guardedRequest instead vets the address inside the socket's
// own lookup, so the address that was checked is the one that is connected to.

/** A DNS lookup that fails if the name resolves to any non-public address. */
export const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
  lookupCb(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const list = addresses as { address: string; family: number }[];
    if (list.length === 0 || list.some((a) => isPrivateAddress(a.address))) {
      return callback(new UnsafeUrlError("That address is on a private network") as NodeJS.ErrnoException, "", 0);
    }
    if ((options as { all?: boolean }).all) {
      (callback as unknown as (e: null, a: typeof list) => void)(null, list);
    } else {
      callback(null, list[0].address, list[0].family);
    }
  });
};

export interface GuardedResponse {
  status: number;
  ok: boolean;
  /** The body parsed as JSON, or null when it isn't JSON. */
  json: unknown;
}

/**
 * A small JSON request to a user-supplied URL. Redirects are not followed, the
 * response body is capped, and unless `allowPrivate` the connection can only
 * go to a public address (literal or resolved). Throws UnsafeUrlError for a
 * refused address; other failures reject with the underlying error.
 */
export function guardedRequest(
  url: string,
  opts: {
    method?: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    allowPrivate?: boolean;
  } = {},
): Promise<GuardedResponse> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try {
      u = parseBaseUrl(url);
    } catch (e) {
      return reject(e);
    }
    const host = u.hostname.replace(/^\[|\]$/g, "");
    // A literal address never goes through lookup, so vet it here.
    if (!opts.allowPrivate && isIP(host) && isPrivateAddress(host)) {
      return reject(new UnsafeUrlError("That address is on a private network, which only an admin may use"));
    }
    const lib = u.protocol === "https:" ? https : http;
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.body !== undefined) headers["Content-Length"] = String(Buffer.byteLength(opts.body));
    const req = lib.request(
      u,
      {
        method: opts.method ?? "GET",
        headers,
        timeout: opts.timeoutMs ?? 10_000,
        ...(opts.allowPrivate ? {} : { lookup: publicOnlyLookup }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > 256 * 1024) return void req.destroy(new Error("Response too large"));
          chunks.push(c);
        });
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          let json: unknown = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            /* not JSON */
          }
          resolve({ status, ok: status >= 200 && status < 300, json });
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("Request timed out")));
    req.on("error", (e) =>
      reject(
        e instanceof UnsafeUrlError
          ? new UnsafeUrlError("That address is on a private network, which only an admin may use")
          : e,
      ),
    );
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}
