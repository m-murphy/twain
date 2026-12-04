import { describe, expect, it } from "vitest";
import { createHandler, type SraProxyEnv } from "../src/index";

const APP = "https://twain.eppi.center";
const PROXY = "https://twain-sra-odp-proxy.example.workers.dev";
const ENV: SraProxyEnv = { ALLOWED_ORIGINS: APP, ALLOW_LOOPBACK: "true" };
const ODP = "https://sra-pub-run-odp.s3.amazonaws.com";

interface UpstreamCall {
  url: string;
  init: RequestInit;
}

type Upstream = (url: string, init: RequestInit) => Response | Promise<Response>;

function s3Ok(init: ResponseInit = {}, body: BodyInit | null = "NCBI.sra-bytes"): Response {
  return new Response(body, {
    status: 200,
    ...init,
    headers: {
      "Content-Length": "14",
      "Accept-Ranges": "bytes",
      ETag: '"abc-4"',
      "Last-Modified": "Wed, 01 May 2024 00:00:00 GMT",
      "Content-Type": "application/x-troff-man",
      "x-amz-request-id": "REQ",
      "x-amz-id-2": "ID2",
      Server: "AmazonS3",
      "Set-Cookie": "s3=1",
      ...(init.headers as Record<string, string> | undefined),
    },
  });
}

function setup(upstream: Upstream = () => s3Ok()) {
  const calls: UpstreamCall[] = [];
  const handler = createHandler(async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    return upstream(String(input), init ?? {});
  });
  const send = (
    path: string,
    options: { method?: string; origin?: string | null; headers?: Record<string, string>; env?: SraProxyEnv } = {},
  ) => {
    const headers: Record<string, string> = { ...options.headers };
    if (options.origin !== null) headers["Origin"] = options.origin ?? APP;
    return handler.fetch(
      new Request(`${PROXY}${path}`, { method: options.method ?? "GET", headers }),
      options.env ?? ENV,
    );
  };
  return { calls, send };
}

describe("health", () => {
  it("returns 200 without touching upstream", async () => {
    const { calls, send } = setup();
    const res = await send("/health", { origin: null });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(0);
  });
});

describe("proxied run file", () => {
  it("streams the ODP object for a valid accession with CORS for an allowed origin", async () => {
    const { calls, send } = setup();
    const res = await send("/sra/SRR11867614");
    expect(calls.map((c) => c.url)).toEqual([`${ODP}/sra/SRR11867614/SRR11867614`]);
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.redirect).toBe("manual");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("NCBI.sra-bytes");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(APP);
    expect(res.headers.get("Vary")).toBe("Origin");
    expect(res.headers.get("Access-Control-Expose-Headers")).toBe(
      "Content-Length, Content-Range, Accept-Ranges, ETag",
    );
  });
});

describe("accession validation and SSRF attempts", () => {
  it.each([
    ["DRR000001", "DRR000001"],
    ["ERR1", "ERR1"],
    ["SRR123456789012", "SRR123456789012"],
  ])("accepts %s", async (acc, expected) => {
    const { calls, send } = setup();
    const res = await send(`/sra/${acc}`);
    expect(res.status).toBe(200);
    expect(calls[0]!.url).toBe(`${ODP}/sra/${expected}/${expected}`);
  });

  it.each([
    "/sra/srr11867614",
    "/sra/SRR",
    "/sra/SRR1234567890123",
    "/sra/SRX11867614",
    "/sra/SRR1%2F..%2F..%2Fsecret",
    "/sra/SRR1%2Fevil.example.com",
    "/sra/SRR11867614/SRR11867614",
    "/sra/SRR11867614?host=evil.example.com",
    "/sra/SRR11867614?",
    "/sra/https://evil.example.com/x",
    "/sra/%53RR1",
    "/sra/",
  ])("rejects %s with 400 and never calls upstream", async (path) => {
    const { calls, send } = setup();
    const res = await send(path);
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it.each(["/", "/sra", "/SRR1", "/sra/../evil", "/sra/SRR1/../../etc/passwd", "/s3/SRR1"])(
    "returns 404 for other path %s without calling upstream",
    async (path) => {
      const { calls, send } = setup();
      const res = await send(path);
      expect(res.status).toBe(404);
      expect(calls).toHaveLength(0);
    },
  );

  it("never forwards client headers other than Range", async () => {
    const { calls, send } = setup();
    await send("/sra/SRR1", {
      headers: {
        Cookie: "a=b",
        Authorization: "Bearer x",
        "If-None-Match": '"abc"',
        "X-Forwarded-Host": "evil.example.com",
        Range: "bytes=0-7",
      },
    });
    expect([...new Headers(calls[0]!.init.headers).keys()]).toEqual(["range"]);
  });
});

describe("methods and preflight", () => {
  it("answers OPTIONS preflight allowing GET, HEAD and the Range header", async () => {
    const { calls, send } = setup();
    const res = await send("/sra/SRR1", {
      method: "OPTIONS",
      headers: { "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "range" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(APP);
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("GET, HEAD");
    expect(res.headers.get("Access-Control-Allow-Headers")).toBe("Range");
    expect(Number(res.headers.get("Access-Control-Max-Age"))).toBeGreaterThan(0);
    expect(calls).toHaveLength(0);
  });

  it.each(["POST", "PUT", "DELETE", "PATCH"])("returns 405 for %s", async (method) => {
    const { calls, send } = setup();
    const res = await send("/sra/SRR1", { method });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, HEAD, OPTIONS");
    expect(calls).toHaveLength(0);
  });

  it("forwards HEAD upstream and returns length headers with no body", async () => {
    const { calls, send } = setup(() => s3Ok({ headers: { "Content-Length": "33381080" } }, null));
    const res = await send("/sra/SRR11867614", { method: "HEAD" });
    expect(calls[0]!.init.method).toBe("HEAD");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBe("33381080");
    expect(res.body).toBeNull();
  });
});

describe("origins", () => {
  it("serves loopback origins when ALLOW_LOOPBACK is true", async () => {
    const { send } = setup();
    const res = await send("/sra/SRR1", { origin: "http://localhost:5173" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:5173");
  });

  it("rejects loopback origins when ALLOW_LOOPBACK is not set", async () => {
    const { calls, send } = setup();
    const res = await send("/sra/SRR1", { origin: "http://127.0.0.1:5173", env: { ALLOWED_ORIGINS: APP } });
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it.each(["GET", "OPTIONS"])("returns 403 with no CORS headers for a disallowed origin (%s)", async (method) => {
    const { calls, send } = setup();
    const res = await send("/sra/SRR1", { method, origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(res.headers.get("Access-Control-Expose-Headers")).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("does not treat an allowed origin as a prefix", async () => {
    const { send } = setup();
    expect((await send("/sra/SRR1", { origin: `${APP}.evil.example` })).status).toBe(403);
    expect((await send("/sra/SRR1", { origin: "http://localhost.evil.example" })).status).toBe(403);
  });

  it("accepts comma- or whitespace-separated ALLOWED_ORIGINS", async () => {
    const { send } = setup();
    const env = { ALLOWED_ORIGINS: `https://a.example, ${APP}\nhttps://b.example` };
    expect((await send("/sra/SRR1", { env })).status).toBe(200);
    expect((await send("/sra/SRR1", { env, origin: "https://b.example" })).status).toBe(200);
  });

  it("serves requests without an Origin (curl) without CORS headers", async () => {
    const { send } = setup();
    const res = await send("/sra/SRR1", { origin: null });
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});

describe("Range", () => {
  it.each([
    ["bytes=0-7", "bytes=0-7"],
    ["bytes=100-", "bytes=100-"],
    ["bytes=-512", "bytes=-512"],
    [" bytes=5-5 ", "bytes=5-5"],
  ])("forwards %s", async (range, forwarded) => {
    const { calls, send } = setup(() =>
      s3Ok({ status: 206, headers: { "Content-Range": "bytes 0-7/33381080", "Content-Length": "8" } }, "NCBI.sra"),
    );
    const res = await send("/sra/SRR1", { headers: { Range: range } });
    expect(new Headers(calls[0]!.init.headers).get("Range")).toBe(forwarded);
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 0-7/33381080");
  });

  it.each([
    "bytes=0-7,10-20",
    "bytes=7-0",
    "bytes=-0",
    "bytes=-",
    "items=0-7",
    "bytes=a-b",
    "bytes=0-7 X-Evil: 1",
    "bytes=1234567890123456-",
    "",
  ])("rejects %j with 400", async (range) => {
    const { calls, send } = setup();
    const res = await send("/sra/SRR1", { headers: { Range: range } });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe("status mapping", () => {
  it.each([
    [200, 200],
    [206, 206],
    [304, 304],
    [404, 404],
    [416, 416],
    [403, 404],
    [301, 502],
    [302, 502],
    [307, 502],
    [400, 502],
    [401, 502],
    [429, 502],
    [500, 502],
    [503, 502],
    [504, 504],
  ])("upstream %i becomes %i", async (upstreamStatus, expected) => {
    const { send } = setup(
      () =>
        new Response(upstreamStatus === 304 ? null : "<Error/>", {
          status: upstreamStatus,
          headers: { Location: "https://evil.example.com/", "Content-Range": "bytes */100" },
        }),
    );
    const res = await send("/sra/SRR1");
    expect(res.status).toBe(expected);
    expect(res.headers.get("Location")).toBeNull();
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(APP);
    if (expected === 404) expect(await res.text()).toMatch(/not in the AWS Open Data/);
    if (expected >= 502) expect(await res.text()).toMatch(new RegExp(String(upstreamStatus)));
  });

  it("passes Content-Range through on 416", async () => {
    const { send } = setup(() => new Response(null, { status: 416, headers: { "Content-Range": "bytes */100" } }));
    const res = await send("/sra/SRR1", { headers: { Range: "bytes=200-" } });
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe("bytes */100");
  });

  it("returns 502 when the upstream fetch throws", async () => {
    const { send } = setup(() => {
      throw new TypeError("network down");
    });
    const res = await send("/sra/SRR1");
    expect(res.status).toBe(502);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(APP);
  });
});

describe("response headers", () => {
  it("keeps only the allow-listed upstream headers and forces octet-stream", async () => {
    const { send } = setup();
    const res = await send("/sra/SRR1");
    const names = [...res.headers.keys()].sort();
    expect(names).toEqual(
      [
        "accept-ranges",
        "access-control-allow-origin",
        "access-control-expose-headers",
        "cache-control",
        "content-length",
        "content-type",
        "etag",
        "last-modified",
        "vary",
      ].sort(),
    );
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("ETag")).toBe('"abc-4"');
  });

  it("asks Cloudflare not to cache the subrequest", async () => {
    const { calls, send } = setup();
    await send("/sra/SRR1");
    expect(calls[0]!.init).toMatchObject({ cache: "no-store", redirect: "manual" });
  });
});

describe("streaming", () => {
  it("returns the response before upstream finishes and relays chunks as they arrive", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const { send } = setup(() => s3Ok({}, body));
    const res = await send("/sra/SRR1");
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    controller.enqueue(new TextEncoder().encode("NCBI.sra"));
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("NCBI.sra");

    controller.enqueue(new TextEncoder().encode("more"));
    controller.close();
    const second = await reader.read();
    expect(new TextDecoder().decode(second.value)).toBe("more");
    expect((await reader.read()).done).toBe(true);
  });
});
