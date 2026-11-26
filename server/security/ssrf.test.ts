import { describe, expect, it, vi } from "vitest";
import {
  SafeFetchError,
  assertSafeExternalUrl,
  isPublicIp,
  safeFetch,
  type RequestOptions,
  type RequestResult,
} from "./ssrf";

const PUB = "93.184.216.34";
const PUB2 = "8.8.8.8";

describe("isPublicIp", () => {
  it.each([PUB, PUB2, "1.1.1.1", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1", "198.17.0.1", "198.20.0.1", "2606:4700:4700::1111", "2001:4860:4860::8888"])(
    "allows public %s",
    (ip) => expect(isPublicIp(ip)).toBe(true),
  );

  it.each([
    "0.0.0.0", "0.1.2.3", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.255", "127.0.0.1", "127.255.255.254",
    "169.254.169.254", "169.254.0.1", "172.16.0.1", "172.31.255.255", "192.0.0.1", "192.0.2.5", "192.168.1.1",
    "198.18.0.1", "198.19.255.255", "198.51.100.7", "203.0.113.9", "224.0.0.1", "239.255.255.255", "240.0.0.1",
    "255.255.255.255",
  ])("blocks IPv4 %s", (ip) => expect(isPublicIp(ip)).toBe(false));

  it.each([
    "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "febf::1", "fec0::1", "ff02::1", "2001:db8::1",
    "2001:0db8:ffff::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "::ffff:a9fe:a9fe",
    "0:0:0:0:0:ffff:c0a8:0101", "64:ff9b::7f00:1", "64:ff9b::169.254.169.254", "2002:7f00:1::1", "2002:a00:1::",
  ])("blocks IPv6 %s", (ip) => expect(isPublicIp(ip)).toBe(false));

  it("allows IPv6 forms embedding public IPv4", () => {
    expect(isPublicIp("::ffff:8.8.8.8")).toBe(true);
    expect(isPublicIp("::ffff:808:808")).toBe(true);
    expect(isPublicIp("64:ff9b::808:808")).toBe(true);
    expect(isPublicIp("2002:808:808::1")).toBe(true);
  });

  it.each(["", "abc", "1.2.3", "1.2.3.4.5", "256.1.1.1", "1.2.3.-4", "::g", "1::2::3", "fe80::1%eth0", "[::1]"])(
    "invalid %j -> false",
    (ip) => expect(isPublicIp(ip)).toBe(false),
  );
});

const resolvePublic = async () => [PUB];

async function codeOf(p: Promise<unknown>): Promise<SafeFetchError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(SafeFetchError);
    return e as SafeFetchError;
  }
  throw new Error("expected rejection");
}

describe("assertSafeExternalUrl", () => {
  const a = (u: string, resolve = resolvePublic) => assertSafeExternalUrl(u, { resolve });

  it("accepts public URL and returns addresses", async () => {
    const r = await a("https://example.com/x?y=1");
    expect(r.url.hostname).toBe("example.com");
    expect(r.addresses).toEqual([PUB]);
  });

  it.each(["http://2130706433/", "http://0x7f.1/", "http://0177.0.0.1/", "http://127.1/", "http://0x7f000001/"])(
    "blocks alt-encoded loopback %s",
    async (u) => expect((await codeOf(a(u))).code).toBe("BLOCKED_IP"),
  );

  it.each(["http://[::1]/", "http://[::ffff:7f00:1]/", "http://[fe80::1]/", "http://[::ffff:127.0.0.1]/"])(
    "blocks IPv6 literal %s",
    async (u) => expect((await codeOf(a(u))).code).toBe("BLOCKED_IP"),
  );

  it("allows public IPv6 literal", async () => {
    const r = await a("http://[2606:4700:4700::1111]/");
    expect(r.addresses).toEqual(["2606:4700:4700::1111"]);
  });

  it("blocks metadata IP", async () => {
    expect((await codeOf(a("http://169.254.169.254/latest/meta-data/"))).code).toBe("BLOCKED_IP");
  });

  it.each([
    "http://localhost/", "http://LOCALHOST:3000/", "http://foo.localhost/", "http://printer.local/", "http://db.internal/",
    "http://metadata.google.internal/", "http://x.localdomain/", "http://localhost./",
  ])("blocks hostname %s", async (u) => expect((await codeOf(a(u))).code).toBe("BLOCKED_HOST"));

  it.each(["file:///etc/passwd", "ftp://example.com/", "gopher://example.com/", "javascript:alert(1)", "data:text/html,hi"])(
    "blocks protocol %s",
    async (u) => expect((await codeOf(a(u))).code).toBe("BLOCKED_PROTOCOL"),
  );

  it("blocks credentials", async () => {
    expect((await codeOf(a("http://user:pass@example.com/"))).code).toBe("BLOCKED_CREDENTIALS");
    expect((await codeOf(a("https://user@example.com/"))).code).toBe("BLOCKED_CREDENTIALS");
  });

  it.each(["", "not a url", "http://", "http://[::1", "//example.com"])("malformed %j", async (u) =>
    expect((await codeOf(a(u))).code).toBe("INVALID_URL"),
  );

  it("rejects over-long URL", async () => {
    expect((await codeOf(a("https://example.com/" + "a".repeat(2100)))).code).toBe("INVALID_URL");
  });

  it("httpsOnly / allowHttp false reject http", async () => {
    expect((await codeOf(assertSafeExternalUrl("http://example.com/", { resolve: resolvePublic, httpsOnly: true }))).code).toBe("BLOCKED_PROTOCOL");
    expect((await codeOf(assertSafeExternalUrl("http://example.com/", { resolve: resolvePublic, allowHttp: false }))).code).toBe("BLOCKED_PROTOCOL");
  });

  it("blocks mixed public+private resolution", async () => {
    const e = await codeOf(a("https://evil.example/", async () => [PUB, "10.0.0.5"]));
    expect(e.code).toBe("BLOCKED_IP");
  });

  it("blocks private-only and mapped-IPv6 resolution", async () => {
    expect((await codeOf(a("https://evil.example/", async () => ["::ffff:7f00:1"]))).code).toBe("BLOCKED_IP");
  });

  it("DNS failure / empty -> DNS_FAILED", async () => {
    expect((await codeOf(a("https://nx.example/", async () => []))).code).toBe("DNS_FAILED");
    expect((await codeOf(a("https://nx.example/", async () => { throw new Error("ENOTFOUND"); }))).code).toBe("DNS_FAILED");
  });
});

// ---- safeFetch helpers
type Resp = { statusCode?: number; headers?: Record<string, string>; chunks?: string[] };

function mkResult(r: Resp, state?: { destroyed: boolean; consumed: number }): RequestResult {
  const chunks = r.chunks ?? ["<html>ok</html>"];
  const st = state ?? { destroyed: false, consumed: 0 };
  async function* gen() {
    for (const c of chunks) {
      if (st.destroyed) return;
      st.consumed++;
      yield Buffer.from(c);
    }
  }
  return {
    statusCode: r.statusCode ?? 200,
    headers: { "content-type": "text/html; charset=utf-8", ...(r.headers ?? {}) },
    stream: gen(),
    destroy: () => {
      st.destroyed = true;
    },
  };
}

describe("safeFetch", () => {
  it("fetches via pinned IP with fixed headers", async () => {
    const calls: RequestOptions[] = [];
    const res = await safeFetch("https://example.com/page?q=1", {
      resolve: resolvePublic,
      headers: { Cookie: "a=b", Authorization: "Bearer x", "X-Evil": "1", Accept: "text/html" },
      requestImpl: async (o) => {
        calls.push(o);
        return mkResult({});
      },
    });
    expect(res.status).toBe(200);
    expect(res.text()).toBe("<html>ok</html>");
    expect(res.finalUrl).toBe("https://example.com/page?q=1");
    expect(calls).toHaveLength(1);
    const o = calls[0];
    expect(o.host).toBe(PUB);
    expect(o.servername).toBe("example.com");
    expect(o.path).toBe("/page?q=1");
    expect(o.headers.Host).toBe("example.com");
    expect(o.headers["Accept-Encoding"]).toBe("identity");
    expect(o.headers["User-Agent"]).toBe("StudentGPT-ResearchBot/1.0");
    const names = Object.keys(o.headers).map((h) => h.toLowerCase());
    expect(names).not.toContain("cookie");
    expect(names).not.toContain("authorization");
    expect(names).not.toContain("x-evil");
    expect(o.headers.Accept).toBe("text/html");
  });

  it("includes non-default port in Host header", async () => {
    let o!: RequestOptions;
    await safeFetch("http://example.com:8080/", {
      resolve: resolvePublic,
      requestImpl: async (x) => ((o = x), mkResult({})),
    });
    expect(o.headers.Host).toBe("example.com:8080");
    expect(o.port).toBe(8080);
  });

  it("blocks unsafe initial URL without requesting", async () => {
    const requestImpl = vi.fn();
    const e = await codeOf(safeFetch("http://127.0.0.1/", { resolve: resolvePublic, requestImpl }));
    expect(e.code).toBe("BLOCKED_IP");
    expect(requestImpl).not.toHaveBeenCalled();
  });

  it("blocks redirect to private IP", async () => {
    const requestImpl = vi.fn(async () => mkResult({ statusCode: 302, headers: { location: "http://10.0.0.1/admin" } }));
    const e = await codeOf(safeFetch("https://example.com/", { resolve: resolvePublic, requestImpl }));
    expect(e.code).toBe("BLOCKED_IP");
    expect(requestImpl).toHaveBeenCalledTimes(1);
  });

  it("blocks redirect to metadata", async () => {
    const requestImpl = vi.fn(async () => mkResult({ statusCode: 301, headers: { location: "http://169.254.169.254/latest/meta-data/" } }));
    const e = await codeOf(safeFetch("https://example.com/", { resolve: resolvePublic, requestImpl }));
    expect(e.code).toBe("BLOCKED_IP");
  });

  it("blocks redirect to bad protocol and credentials", async () => {
    for (const [loc, code] of [["file:///etc/passwd", "BLOCKED_PROTOCOL"], ["http://u:p@example.com/", "BLOCKED_CREDENTIALS"]]) {
      const e = await codeOf(
        safeFetch("https://example.com/", {
          resolve: resolvePublic,
          requestImpl: async () => mkResult({ statusCode: 302, headers: { location: loc } }),
        }),
      );
      expect(e.code).toBe(code);
    }
  });

  it("follows relative redirect to public host", async () => {
    const paths: string[] = [];
    const res = await safeFetch("https://example.com/a/b", {
      resolve: resolvePublic,
      requestImpl: async (o) => {
        paths.push(o.path);
        return paths.length === 1 ? mkResult({ statusCode: 302, headers: { location: "../c?x=1" } }) : mkResult({});
      },
    });
    expect(paths).toEqual(["/a/b", "/c?x=1"]);
    expect(res.finalUrl).toBe("https://example.com/c?x=1");
  });

  it("redirect loop exceeding max -> TOO_MANY_REDIRECTS", async () => {
    const requestImpl = vi.fn(async () => mkResult({ statusCode: 302, headers: { location: "/loop" } }));
    const e = await codeOf(safeFetch("https://example.com/", { resolve: resolvePublic, requestImpl, maxRedirects: 3 }));
    expect(e.code).toBe("TOO_MANY_REDIRECTS");
    expect(requestImpl).toHaveBeenCalledTimes(4);
  });

  it("DNS rebinding: pins first validated IP; rebind on redirect hop is blocked", async () => {
    let n = 0;
    const resolve = vi.fn(async () => (n++ === 0 ? [PUB] : ["127.0.0.1"]));
    const hosts: string[] = [];
    const e = await codeOf(
      safeFetch("https://rebind.example/", {
        resolve,
        requestImpl: async (o) => {
          hosts.push(o.host);
          return mkResult({ statusCode: 302, headers: { location: "https://rebind.example/next" } });
        },
      }),
    );
    expect(e.code).toBe("BLOCKED_IP");
    expect(hosts).toEqual([PUB]); // only the validated IP was ever connected to
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("DNS rebinding: single resolution per hop, connection uses that result", async () => {
    let n = 0;
    const resolve = vi.fn(async () => (n++ === 0 ? [PUB] : ["10.0.0.1"]));
    let host = "";
    await safeFetch("https://rebind.example/", {
      resolve,
      requestImpl: async (o) => ((host = o.host), mkResult({})),
    });
    expect(host).toBe(PUB);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("aborts oversized body mid-stream", async () => {
    const st = { destroyed: false, consumed: 0 };
    const chunks = Array.from({ length: 50 }, () => "x".repeat(100));
    const e = await codeOf(
      safeFetch("https://example.com/", {
        resolve: resolvePublic,
        maxBytes: 450,
        requestImpl: async () => mkResult({ chunks }, st),
      }),
    );
    expect(e.code).toBe("TOO_LARGE");
    expect(st.destroyed).toBe(true);
    expect(st.consumed).toBeLessThan(chunks.length);
    expect(st.consumed).toBeLessThanOrEqual(6);
  });

  it("rejects large Content-Length before reading", async () => {
    const st = { destroyed: false, consumed: 0 };
    const e = await codeOf(
      safeFetch("https://example.com/", {
        resolve: resolvePublic,
        maxBytes: 1000,
        requestImpl: async () => mkResult({ headers: { "content-length": "999999" } }, st),
      }),
    );
    expect(e.code).toBe("TOO_LARGE");
    expect(st.destroyed).toBe(true);
    expect(st.consumed).toBe(0);
  });

  it("rejects bad content type", async () => {
    const e = await codeOf(
      safeFetch("https://example.com/", {
        resolve: resolvePublic,
        requestImpl: async () => mkResult({ headers: { "content-type": "application/octet-stream" } }),
      }),
    );
    expect(e.code).toBe("BAD_CONTENT_TYPE");
  });

  it("accepts json content type with charset", async () => {
    const r = await safeFetch("https://example.com/", {
      resolve: resolvePublic,
      requestImpl: async () => mkResult({ headers: { "content-type": "Application/JSON; charset=utf-8" }, chunks: ["{}"] }),
    });
    expect(r.text()).toBe("{}");
  });

  it("non-2xx -> HTTP_ERROR", async () => {
    for (const statusCode of [404, 500, 304]) {
      const e = await codeOf(
        safeFetch("https://example.com/", { resolve: resolvePublic, requestImpl: async () => mkResult({ statusCode }) }),
      );
      expect(e.code).toBe("HTTP_ERROR");
    }
  });

  it("times out when request hangs", async () => {
    const e = await codeOf(
      safeFetch("https://example.com/", {
        resolve: resolvePublic,
        timeoutMs: 30,
        requestImpl: () => new Promise(() => {}),
      }),
    );
    expect(e.code).toBe("TIMEOUT");
  });

  it("times out on slow stream and destroys it", async () => {
    const st = { destroyed: false };
    const e = await codeOf(
      safeFetch("https://example.com/", {
        resolve: resolvePublic,
        timeoutMs: 30,
        requestImpl: async () => ({
          statusCode: 200,
          headers: { "content-type": "text/plain" },
          stream: (async function* () {
            await new Promise(() => {});
            yield Buffer.from("");
          })(),
          destroy: () => {
            st.destroyed = true;
          },
        }),
      }),
    );
    expect(e.code).toBe("TIMEOUT");
    expect(st.destroyed).toBe(true);
  });

  it("wraps unknown errors", async () => {
    const e = await codeOf(
      safeFetch("https://example.com/", {
        resolve: resolvePublic,
        requestImpl: async () => {
          throw new Error("connect ECONNREFUSED 93.184.216.34:443 stack secret");
        },
      }),
    );
    expect(e.code).toBe("FETCH_FAILED");
    expect(e.userMessage).not.toContain("93.184");
  });

  it("userMessage never leaks IPs or hostnames", async () => {
    const cases: Array<[string, SafeFetchOptionsLike]> = [
      ["http://169.254.169.254/latest/meta-data/", {}],
      ["http://secret-host.internal/", {}],
      ["https://private.example/", { resolve: async () => ["10.1.2.3"] }],
      ["https://nx.example/", { resolve: async () => [] }],
      ["http://user:pw@example.com/", {}],
    ];
    for (const [u, o] of cases) {
      const e = await codeOf(safeFetch(u, { resolve: resolvePublic, ...o }));
      for (const s of ["169.254", "10.1.2.3", "secret-host", "private.example", "nx.example", "pw", "example.com", "internal"]) {
        expect(e.userMessage).not.toContain(s);
      }
      expect(e.userMessage.length).toBeGreaterThan(0);
    }
  });
});

type SafeFetchOptionsLike = { resolve?: (h: string) => Promise<string[]> };
