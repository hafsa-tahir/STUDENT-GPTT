import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";

// ---------------------------------------------------------------- IP checks

function parseV4(ip: string): number[] | null {
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts.every((n) => n >= 0 && n <= 255) ? parts : null;
}

function isPublicV4Octets(o: number[]): boolean {
  const [a, b, c] = o;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

function parseV6(input: string): number[] | null {
  let ip = input;
  const zone = ip.indexOf("%");
  if (zone !== -1) return null; // zone ids are never valid for public targets
  if (!net.isIPv6(ip)) return null;
  // embedded dotted IPv4 tail
  const lastColon = ip.lastIndexOf(":");
  const tail = ip.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseV4(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ip = ip.slice(0, lastColon + 1) + hi + ":" + lo;
  }
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  let groups: string[];
  if (halves.length === 2) {
    const missing = 8 - head.length - rest.length;
    if (missing < 0) return null;
    groups = [...head, ...Array(missing).fill("0"), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => parseInt(g, 16));
  return nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff) ? null : nums;
}

function v4FromGroups(hi: number, lo: number): number[] {
  return [hi >> 8, hi & 255, lo >> 8, lo & 255];
}

export function isPublicIp(ip: string): boolean {
  if (typeof ip !== "string" || ip.length === 0) return false;
  const v4 = parseV4(ip);
  if (v4) return isPublicV4Octets(v4);
  const g = parseV6(ip);
  if (!g) return false;
  const allZeroTo = (n: number) => g.slice(0, n).every((x) => x === 0);
  // ::, ::1 and deprecated IPv4-compatible ::/96
  if (allZeroTo(6)) return false;
  // IPv4-mapped ::ffff:0:0/96
  if (allZeroTo(5) && g[5] === 0xffff) return isPublicV4Octets(v4FromGroups(g[6], g[7]));
  // 64:ff9b::/96 NAT64
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
    return isPublicV4Octets(v4FromGroups(g[6], g[7]));
  }
  // 6to4 2002::/16
  if (g[0] === 0x2002) return isPublicV4Octets(v4FromGroups(g[1], g[2]));
  // Only global unicast 2000::/3 is considered routable
  if ((g[0] & 0xe000) !== 0x2000) return false;
  // 2001:db8::/32 documentation
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false;
  return true;
}

// ------------------------------------------------------------------- errors

const GENERIC_MESSAGES: Record<string, string> = {
  INVALID_URL: "That link doesn't look valid.",
  BLOCKED_PROTOCOL: "Only regular web links (http or https) are supported.",
  BLOCKED_CREDENTIALS: "Links containing login details are not supported.",
  BLOCKED_HOST: "That address can't be accessed for security reasons.",
  BLOCKED_IP: "That address can't be accessed for security reasons.",
  DNS_FAILED: "We couldn't find that website.",
  TOO_MANY_REDIRECTS: "That link redirected too many times.",
  TIMEOUT: "The website took too long to respond.",
  TOO_LARGE: "That page is too large to read.",
  BAD_CONTENT_TYPE: "That link doesn't point to a readable web page.",
  HTTP_ERROR: "The website returned an error.",
  FETCH_FAILED: "We couldn't retrieve that page.",
};

export class SafeFetchError extends Error {
  code: string;
  userMessage: string;
  constructor(code: string, internalMessage?: string) {
    super(internalMessage ?? code);
    this.name = "SafeFetchError";
    this.code = code;
    this.userMessage = GENERIC_MESSAGES[code] ?? GENERIC_MESSAGES.FETCH_FAILED;
  }
}

// ----------------------------------------------------------------- URL check

export interface AssertOptions {
  allowHttp?: boolean;
  httpsOnly?: boolean;
  resolve?: (hostname: string) => Promise<string[]>;
}

const MAX_URL_LENGTH = 2048;

const defaultResolve = async (hostname: string): Promise<string[]> => {
  const res = await dns.lookup(hostname, { all: true });
  return res.map((r) => r.address);
};

function isBlockedHostname(h: string): boolean {
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h.endsWith(".localdomain") ||
    h === "metadata.google.internal"
  );
}

export async function assertSafeExternalUrl(
  raw: string,
  opts: AssertOptions = {},
): Promise<{ url: URL; addresses: string[] }> {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_URL_LENGTH) {
    throw new SafeFetchError("INVALID_URL", "bad length");
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new SafeFetchError("INVALID_URL", "unparseable");
  }
  const allowHttp = opts.allowHttp ?? true;
  if (url.protocol === "http:") {
    if (opts.httpsOnly || !allowHttp) throw new SafeFetchError("BLOCKED_PROTOCOL", "http disallowed");
  } else if (url.protocol !== "https:") {
    throw new SafeFetchError("BLOCKED_PROTOCOL", "protocol");
  }
  if (url.username || url.password) throw new SafeFetchError("BLOCKED_CREDENTIALS");

  let host = url.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  host = host.replace(/\.$/, "");
  if (!host) throw new SafeFetchError("BLOCKED_HOST", "empty host");

  if (net.isIP(host)) {
    if (!isPublicIp(host)) throw new SafeFetchError("BLOCKED_IP", "private literal");
    return { url, addresses: [host] };
  }
  if (isBlockedHostname(host) || !/^[a-z0-9._-]+$/.test(host)) {
    throw new SafeFetchError("BLOCKED_HOST", "blocked hostname");
  }
  let addresses: string[];
  try {
    addresses = await (opts.resolve ?? defaultResolve)(host);
  } catch {
    throw new SafeFetchError("DNS_FAILED", "resolve error");
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new SafeFetchError("DNS_FAILED", "no records");
  }
  for (const a of addresses) {
    if (!isPublicIp(a)) throw new SafeFetchError("BLOCKED_IP", "resolved to non-public address");
  }
  return { url, addresses };
}

// ----------------------------------------------------------------- safeFetch

export interface RequestOptions {
  protocol: "http:" | "https:";
  host: string; // pinned validated IP
  port: number;
  path: string;
  method: "GET";
  headers: Record<string, string>;
  servername?: string;
  signal: AbortSignal;
}

export interface RequestResult {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  stream: AsyncIterable<Buffer | Uint8Array>;
  destroy(): void;
}

export interface SafeFetchOptions {
  maxRedirects?: number;
  timeoutMs?: number;
  maxBytes?: number;
  allowedContentTypes?: string[];
  headers?: Record<string, string>;
  allowHttp?: boolean;
  httpsOnly?: boolean;
  resolve?: (hostname: string) => Promise<string[]>;
  requestImpl?: (options: RequestOptions) => Promise<RequestResult>;
}

export interface SafeFetchResult {
  status: number;
  finalUrl: string;
  contentType: string;
  body: Buffer;
  text(): string;
}

const DEFAULT_TYPES = [
  "text/html",
  "text/plain",
  "application/xhtml+xml",
  "application/xml",
  "text/xml",
  "application/json",
];

const defaultRequestImpl = (o: RequestOptions): Promise<RequestResult> =>
  new Promise((resolve, reject) => {
    const mod = o.protocol === "https:" ? https : http;
    const req = mod.request(
      {
        host: o.host,
        port: o.port,
        path: o.path,
        method: o.method,
        headers: o.headers,
        signal: o.signal,
        ...(o.protocol === "https:" ? { servername: o.servername, rejectUnauthorized: true } : {}),
        agent: false,
      },
      (res) => {
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          stream: res,
          destroy: () => {
            res.destroy();
            req.destroy();
          },
        });
      },
    );
    req.on("error", reject);
    req.end();
  });

function headerStr(v: string | string[] | undefined): string {
  return Array.isArray(v) ? (v[0] ?? "") : (v ?? "");
}

export async function safeFetch(rawUrl: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const maxRedirects = opts.maxRedirects ?? 3;
  const timeoutMs = opts.timeoutMs ?? 8000;
  const maxBytes = opts.maxBytes ?? 1_500_000;
  const allowed = (opts.allowedContentTypes ?? DEFAULT_TYPES).map((t) => t.toLowerCase());
  const requestImpl = opts.requestImpl ?? defaultRequestImpl;

  const extra: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    const lk = k.toLowerCase();
    if ((lk === "accept" || lk === "accept-language") && typeof v === "string" && !/[\r\n]/.test(v)) {
      extra[lk] = v;
    }
  }

  const controller = new AbortController();
  let active: RequestResult | null = null;
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      try {
        active?.destroy();
      } catch {
        /* ignore */
      }
      reject(new SafeFetchError("TIMEOUT", "overall timeout"));
    }, timeoutMs);
  });
  timeoutPromise.catch(() => {});

  const work = async (): Promise<SafeFetchResult> => {
    let current = rawUrl;
    for (let hop = 0; ; hop++) {
      const { url, addresses } = await assertSafeExternalUrl(current, {
        allowHttp: opts.allowHttp,
        httpsOnly: opts.httpsOnly,
        resolve: opts.resolve,
      });
      const ip = addresses[0];
      const isHttps = url.protocol === "https:";
      let hostname = url.hostname;
      if (hostname.startsWith("[")) hostname = hostname.slice(1, -1);

      const res = await requestImpl({
        protocol: url.protocol as "http:" | "https:",
        host: ip,
        port: url.port ? Number(url.port) : isHttps ? 443 : 80,
        path: url.pathname + url.search,
        method: "GET",
        servername: net.isIP(hostname) ? undefined : hostname,
        signal: controller.signal,
        headers: {
          Host: url.host,
          "User-Agent": "StudentGPT-ResearchBot/1.0",
          Accept: extra["accept"] ?? "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.1",
          ...(extra["accept-language"] ? { "Accept-Language": extra["accept-language"] } : {}),
          "Accept-Encoding": "identity",
          Connection: "close",
        },
      });
      active = res;

      const status = res.statusCode;
      if (status >= 300 && status < 400 && status !== 304) {
        const loc = headerStr(res.headers["location"]);
        res.destroy();
        if (!loc) throw new SafeFetchError("HTTP_ERROR", "redirect without location");
        if (hop >= maxRedirects) throw new SafeFetchError("TOO_MANY_REDIRECTS");
        let next: URL;
        try {
          next = new URL(loc, url);
        } catch {
          throw new SafeFetchError("INVALID_URL", "bad redirect");
        }
        current = next.toString();
        continue;
      }
      if (status < 200 || status >= 300) {
        res.destroy();
        throw new SafeFetchError("HTTP_ERROR", `status ${status}`);
      }
      const contentType = headerStr(res.headers["content-type"]);
      const mime = contentType.split(";")[0].trim().toLowerCase();
      if (!allowed.includes(mime)) {
        res.destroy();
        throw new SafeFetchError("BAD_CONTENT_TYPE", mime);
      }
      const cl = headerStr(res.headers["content-length"]);
      if (cl && /^\d+$/.test(cl) && Number(cl) > maxBytes) {
        res.destroy();
        throw new SafeFetchError("TOO_LARGE", "content-length");
      }
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        for await (const chunk of res.stream) {
          const buf = Buffer.from(chunk);
          total += buf.length;
          if (total > maxBytes) {
            res.destroy();
            throw new SafeFetchError("TOO_LARGE", "stream exceeded limit");
          }
          chunks.push(buf);
        }
      } catch (e) {
        res.destroy();
        throw e;
      }
      const body = Buffer.concat(chunks);
      return {
        status,
        finalUrl: url.toString(),
        contentType,
        body,
        text: () => body.toString("utf8"),
      };
    }
  };

  try {
    return await Promise.race([work(), timeoutPromise]);
  } catch (e) {
    if (e instanceof SafeFetchError) throw e;
    if (controller.signal.aborted) throw new SafeFetchError("TIMEOUT", "aborted");
    throw new SafeFetchError("FETCH_FAILED", "unexpected error");
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
