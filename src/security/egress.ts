// Outbound URL egress policy for network tools (SSRF / metadata protection).
// Validates protocol, credentials, literal IPs and DNS-resolved addresses, and
// re-validates every redirect hop. Blocks loopback, private, link-local,
// ULA, multicast, documentation/NAT64/6to4 ranges and localhost names.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import http from "node:http";
import https from "node:https";

const BLOCKED_HOSTNAMES = new Set([
  "localhost", "metadata.google.internal", "metadata", "instance-data",
]);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => n > 255)) return null;
  return (((nums[0] << 24) >>> 0) + (nums[1] << 16) + (nums[2] << 8) + nums[3]) >>> 0;
}

const V4_BLOCKS: Array<[number, number]> = [
  [0x00000000, 8],   // "this" network
  [0x0a000000, 8],   // private
  [0x64400000, 10],  // CGNAT
  [0x7f000000, 8],   // loopback
  [0xa9fe0000, 16],  // link-local
  [0xac100000, 12],  // private
  [0xc0000000, 24],  // IETF protocol assignments
  [0xc0000200, 24],  // documentation
  [0xc0a80000, 16],  // private
  [0xc6120000, 15],  // benchmarking
  [0xc6336400, 24],  // documentation
  [0xcb007100, 24],  // documentation
  [0xe0000000, 4],   // multicast
  [0xf0000000, 4],   // reserved / broadcast
  [0xc0586300, 24],  // 6to4 relay anycast
];

/** True only for globally routable IPv4. */
export function isPublicIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return false;
  for (const [base, bits] of V4_BLOCKS) {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if (((n & mask) >>> 0) === (base >>> 0)) return false;
  }
  return true;
}

function expandIpv6(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/^\[|\]$/g, "");
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  // Embedded IPv4 tail (::ffff:127.0.0.1) → two hex groups.
  const lastColon = s.lastIndexOf(":");
  const tail = s.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = ipv4ToInt(tail);
    if (v4 === null) return null;
    s = s.slice(0, lastColon + 1) + ((v4 >>> 16) & 0xffff).toString(16) + ":" + (v4 & 0xffff).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const groups = [...left, ...Array(missing).fill("0"), ...right].map((g) => parseInt(g || "0", 16));
  if (groups.length !== 8 || groups.some((g) => !Number.isFinite(g) || g < 0 || g > 0xffff)) return null;
  return groups;
}

/** True only for globally routable IPv6. Conservative: unknown special ranges blocked. */
export function isPublicIpv6(ip: string): boolean {
  const g = expandIpv6(ip);
  if (!g) return false;
  if (g.every((x) => x === 0)) return false; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false; // ::1
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    const ipv4 = `${g[6] >>> 8}.${g[6] & 0xff}.${g[7] >>> 8}.${g[7] & 0xff}`;
    if (g[5] === 0 && g.slice(0, 5).every((x) => x === 0)) return false; // deprecated ::/96
    return isPublicIpv4(ipv4);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return false; // ULA fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if ((g[0] & 0xff00) === 0xff00) return false; // multicast ff00::/8
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0010) return false; // ORCHID
  if (g[0] === 0x2001 && g[1] === 0x0002) return false; // benchmarking
  if (g[0] === 0x0064 && g[1] === 0xff9b) return false; // NAT64
  if (g[0] === 0x2002) return false; // 6to4
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false; // discard-only 100::/64
  return true;
}

/** True only if the IP literal (v4 or v6, brackets allowed) is globally routable. */
export function isPublicIp(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, "");
  const family = isIP(bare);
  if (family === 4) return isPublicIpv4(bare);
  if (family === 6) return isPublicIpv6(bare);
  return false;
}

export interface EgressValidation {
  ok: boolean;
  url?: URL;
  error?: string;
  /** Resolved addresses returned by the validation lookup; safeFetchText pins
   *  its TCP connection to one of these so a second DNS answer cannot rebind. */
  addresses?: Array<{ address: string; family: number }>;
}

/** Validate a URL for outbound fetch, including DNS resolution of hostnames. */
export async function validateOutboundUrl(raw: string): Promise<EgressValidation> {
  let u: URL;
  try { u = new URL(raw); } catch { return { ok: false, error: "Invalid URL" }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, error: `Blocked protocol: ${u.protocol}` };
  if (u.username || u.password) return { ok: false, error: "Credentials in URL are not allowed" };
  let host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) return { ok: false, error: "Missing host" };
  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
    return { ok: false, error: "SSRF blocked: internal hostname" };
  }
  const family = isIP(host);
  if (family === 4 || family === 6) {
    if (!isPublicIp(host)) return { ok: false, error: "SSRF blocked: private/loopback/link-local address" };
    return { ok: true, url: u, addresses: [{ address: host, family }] };
  }
  // Hostname: resolve all addresses and reject if ANY is non-public (fail closed).
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    return { ok: false, error: "SSRF blocked: DNS lookup failed" };
  }
  if (!addresses || addresses.length === 0) return { ok: false, error: "SSRF blocked: no DNS answers" };
  for (const a of addresses) {
    if (!isPublicIp(a.address)) return { ok: false, error: `SSRF blocked: hostname resolves to non-public address (${a.address})` };
  }
  return { ok: true, url: u, addresses: addresses.map((a) => ({ address: a.address, family: isIP(a.address) || 4 })) };
}

export interface EgressFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxRedirects?: number;
  maxChars?: number;
}

export type EgressFetchResult =
  | { ok: true; status: number; text: string; finalUrl: string }
  | { ok: false; error: string };

interface PinnedResponse {
  status: number;
  location: string | null;
  text: string;
}

/** One HTTP(S) request pinned to an already-validated IP (prevents DNS rebinding). */
export function pinnedRequest(
  url: URL,
  opts: { method: string; headers: Record<string, string>; body?: string; address: string; family: number; timeoutMs: number; maxBytes: number },
): Promise<PinnedResponse> {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === "https:" ? https : http;
    let req: http.ClientRequest;
    const headers = { ...opts.headers, "Accept-Encoding": "identity" };
    try {
      req = lib.request(url, {
        method: opts.method,
        headers,
        agent: false,
        timeout: opts.timeoutMs,
        lookup: (_hostname: string, lookupOpts: any, cb: any) => {
          if (lookupOpts && lookupOpts.all) cb(null, [{ address: opts.address, family: opts.family }]);
          else cb(null, opts.address, opts.family);
        },
      } as any, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let tooLarge = false;
        res.on("data", (chunk: Buffer) => {
          if (tooLarge) return;
          size += chunk.length;
          if (size > opts.maxBytes) {
            tooLarge = true;
            req.destroy(new Error("Response too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (tooLarge) return;
          resolve({
            status: res.statusCode || 0,
            location: typeof res.headers.location === "string" ? res.headers.location : null,
            text: Buffer.concat(chunks).toString("utf-8"),
          });
        });
        res.on("error", reject);
      });
    } catch (e: any) { reject(e); return; }
    req.on("timeout", () => req.destroy(new Error(`Request timed out after ${opts.timeoutMs}ms`)));
    req.on("error", reject);
    if (opts.body && opts.method !== "GET" && opts.method !== "HEAD") req.write(opts.body);
    req.end();
  });
}

/** Fetch with per-hop egress validation and manual redirect handling. */
export async function safeFetchText(rawUrl: string, opts: EgressFetchOptions = {}): Promise<EgressFetchResult> {
  const maxRedirects = opts.maxRedirects ?? 5;
  const maxChars = opts.maxChars ?? 2_000_000;
  let method = (opts.method || "GET").toUpperCase();
  let body = opts.body;
  let url = rawUrl;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers || {})) {
    if (k.toLowerCase() === "host") continue; // never let the model override the validated host
    headers[k] = String(v);
  }
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const check = await validateOutboundUrl(url);
    if (!check.ok || !check.url) return { ok: false, error: check.error || "SSRF blocked" };
    const pinned = check.addresses?.[0];
    if (!pinned) return { ok: false, error: "SSRF blocked: no validated address" };
    let res: PinnedResponse;
    try {
      res = await pinnedRequest(check.url, {
        method, headers,
        body: method === "GET" || method === "HEAD" ? undefined : body,
        address: pinned.address, family: pinned.family,
        timeoutMs: opts.timeoutMs ?? 15000,
        maxBytes: Math.max(64_000, Math.min(8_000_000, maxChars * 2)),
      });
    } catch (e: any) { return { ok: false, error: e?.message || String(e) }; }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.location;
      if (!loc) return { ok: false, error: "Redirect without Location header" };
      if (hop === maxRedirects) return { ok: false, error: "Too many redirects" };
      try { url = new URL(loc, check.url).toString(); } catch { return { ok: false, error: "Invalid redirect URL" }; }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET"; body = undefined;
      }
      continue;
    }
    return { ok: true, status: res.status, text: res.text.slice(0, maxChars), finalUrl: check.url.toString() };
  }
  return { ok: false, error: "Too many redirects" };
}
