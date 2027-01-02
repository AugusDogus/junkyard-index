import { describe, expect, test } from "bun:test";
import {
  executeEngineFetch,
  isBlockedEngineFetchUrl,
  MAX_ENGINE_FETCH_BINARY_RESPONSE_BYTES,
  MAX_ENGINE_FETCH_RESPONSE_BYTES,
  parseEngineFetchRequest,
} from "./engine-fetch";
import { createIngestionContainerHandler } from "./server";

function proxyOfInit(init: RequestInit | undefined): string | undefined {
  if (init === undefined) return undefined;
  const candidate: unknown = Reflect.get(init, "proxy");
  return typeof candidate === "string" ? candidate : undefined;
}

describe("scripts/ingestion-container/engine-fetch", () => {
  test("parses valid requests including sub-second positive timeouts and rejects malformed payloads", () => {
    expect(parseEngineFetchRequest(null)).toBeNull();
    expect(
      parseEngineFetchRequest({
        transport: "browser",
        url: "https://example.test",
        method: "GET",
        headers: {},
        timeoutMs: 5_000,
        maxBodyBytes: 1024,
      }),
    ).toBeNull();
    expect(
      parseEngineFetchRequest({
        transport: "http",
        url: "https://example.test",
        method: "GET",
        headers: {},
        timeoutMs: 0,
        maxBodyBytes: 1024,
      }),
    ).toBeNull();

    // Sub-second positive timeoutMs (e.g. 700 ms) is accepted cleanly.
    const subSecond = parseEngineFetchRequest({
      transport: "proxy",
      url: "https://example.test/api",
      method: "GET",
      headers: {},
      timeoutMs: 700,
      maxBodyBytes: 1024,
    });
    expect(subSecond?.timeoutMs).toBe(700);

    expect(
      parseEngineFetchRequest({
        transport: "proxy",
        url: "https://example.test/api",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"ok":true}',
        timeoutMs: 10_000,
        maxBodyBytes: 1024,
        sessionId: "sess1234",
      }),
    ).toEqual({
      transport: "proxy",
      url: "https://example.test/api",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"ok":true}',
      timeoutMs: 10_000,
      maxBodyBytes: 1024,
      sessionId: "sess1234",
    });
  });

  test("blocks loopback, private RFC1918, link-local, metadata, and IPv6-mapped internal targets (initial and redirect)", async () => {
    for (const blocked of [
      "http://127.0.0.1/secret",
      "http://localhost:8080/health",
      "http://sub.localhost/test",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5/internal",
      "http://172.16.1.2/internal",
      "http://192.0.0.1/ietf",
      "http://192.168.1.1/admin",
      "http://198.18.0.1/bench",
      "http://198.19.255.254/bench",
      "http://100.64.0.1/cgnat",
      "http://[::1]/secret",
      "http://[::127.0.0.1]/secret",
      "http://[::ffff:127.0.0.1]/secret",
      "http://[64:ff9b::127.0.0.1]/nat64",
      "http://[2002:7f00:1::]/6to4",
      "http://[fec0::1]/site-local",
      "http://[fe80::1]/link-local",
      "http://[fc00::1]/ula",
      "http://metadata.google.internal/computeMetadata/v1/",
    ]) {
      expect(isBlockedEngineFetchUrl(blocked)).toBe(true);
    }

    expect(
      isBlockedEngineFetchUrl("https://www.jolietupullit.com/inventory"),
    ).toBe(false);
    expect(isBlockedEngineFetchUrl("http://198.20.0.1/public")).toBe(false);
    expect(
      isBlockedEngineFetchUrl("http://[2606:4700:4700::1111]/public"),
    ).toBe(false);

    const initialBlocked = await executeEngineFetch({
      transport: "http",
      url: "http://169.254.169.254/latest/meta-data/",
      method: "GET",
      headers: {},
      timeoutMs: 5_000,
      maxBodyBytes: 1024,
    });
    expect(initialBlocked.ok).toBe(false);
    if (!initialBlocked.ok) {
      expect(initialBlocked.detail).toContain("Blocked non-public");
    }

    const redirectBlocked = await executeEngineFetch(
      {
        transport: "http",
        url: "https://yard.test/start",
        method: "GET",
        headers: {},
        timeoutMs: 5_000,
        maxBodyBytes: 1024,
        allowCrossHostRedirect: true,
      },
      {
        fetchImpl: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://127.0.0.1:8080/internal" },
          }),
      },
    );
    expect(redirectBlocked.ok).toBe(false);
    if (!redirectBlocked.ok) {
      expect(redirectBlocked.failureKind).toBe("http");
      expect(redirectBlocked.detail).toContain(
        "Blocked redirect to non-public target",
      );
    }
  });

  test("executes proxy fetch with Evomi sticky session, cookie/header passthrough, and redacts both decoded and percent-encoded passwords", async () => {
    const seenInits: Array<RequestInit | undefined> = [];
    const okRes = await executeEngineFetch(
      {
        transport: "proxy",
        url: "https://yard.test/inventory",
        method: "GET",
        headers: { accept: "text/html" },
        timeoutMs: 5_000,
        maxBodyBytes: 2048,
        sessionId: "sticky42",
      },
      {
        proxyUrl: "http://proxyuser:p%40ss%21word@rp.evomi.com:1000",
        fetchImpl: async (_input, init) => {
          seenInits.push(init);
          return new Response("<html>ok</html>", {
            status: 200,
            headers: {
              "content-type": "text/html",
              "cf-cache-status": "MISS",
              age: "0",
              "set-cookie": "session=abc; Path=/",
            },
          });
        },
      },
    );

    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.status).toBe(200);
      expect(okRes.headers["cf-cache-status"]).toBe("MISS");
      expect(okRes.setCookies).toEqual(["session=abc; Path=/"]);
      expect(okRes.body).toBe("<html>ok</html>");
      expect(okRes.bodyEncoding).toBe("utf8");
    }
    expect(proxyOfInit(seenInits[0])).toBe(
      "http://proxyuser:p%40ss!word_session-sticky42@rp.evomi.com:1000/",
    );

    const errRes = await executeEngineFetch(
      {
        transport: "proxy",
        url: "https://yard.test/inventory",
        method: "GET",
        headers: {},
        timeoutMs: 5_000,
        maxBodyBytes: 2048,
        sessionId: "sticky42",
      },
      {
        proxyUrl: "http://proxyuser:p%40ss%3Dword@rp.evomi.com:1000",
        fetchImpl: async () => {
          throw new Error(
            "Tunnel failed: upper=p%40ss%3Dword_session-sticky42 lower=p%40ss%3dword_session-sticky42 raw=p@ss=word_session-sticky42",
          );
        },
      },
    );

    expect(errRes.ok).toBe(false);
    if (!errRes.ok) {
      expect(errRes.failureKind).toBe("network");
      expect(errRes.detail).not.toContain("p%40ss");
      expect(errRes.detail).not.toContain("p@ss");
      expect(errRes.detail).not.toContain("%3d");
      expect(errRes.detail).not.toContain("%3D");
      expect(errRes.detail).not.toContain("sticky42");
    }
  });

  test("rotates Evomi sticky session once on EPROTO transient tunnel retry and redacts rotated credentials if retry also fails", async () => {
    const proxiesSeen: Array<string | undefined> = [];
    const recovered = await executeEngineFetch(
      {
        transport: "proxy",
        url: "https://yard.test/inventory",
        method: "GET",
        headers: {},
        timeoutMs: 5_000,
        maxBodyBytes: 2048,
        sessionId: "orig1234",
      },
      {
        proxyUrl:
          "http://proxyuser:secretPass99@core-residential.evomi.com:1000",
        fetchImpl: async (_input, init) => {
          proxiesSeen.push(proxyOfInit(init));
          if (proxiesSeen.length === 1) {
            throw Object.assign(
              new Error(
                "write EPROTO 140234:error:1408F10B:SSL routines:ssl3_get_record:wrong version number",
              ),
              { code: "EPROTO" },
            );
          }
          return new Response("<html>recovered</html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        },
      },
    );
    expect(recovered.ok).toBe(true);
    expect(proxiesSeen).toHaveLength(2);
    expect(proxiesSeen[0]).toBe(
      "http://proxyuser:secretPass99_session-orig1234@core-residential.evomi.com:1000/",
    );
    expect(proxiesSeen[1]).toMatch(
      /^http:\/\/proxyuser:secretPass99_session-[a-z0-9]{8}@core-residential\.evomi\.com:1000\/$/,
    );
    expect(proxiesSeen[1]).not.toBe(proxiesSeen[0]);

    const failedProxies: Array<string | undefined> = [];
    const doubleFailed = await executeEngineFetch(
      {
        transport: "proxy",
        url: "https://yard.test/inventory",
        method: "GET",
        headers: {},
        timeoutMs: 5_000,
        maxBodyBytes: 2048,
        sessionId: "orig1234",
      },
      {
        proxyUrl:
          "http://proxyuser:secretPass99@core-residential.evomi.com:1000",
        fetchImpl: async (_input, init) => {
          const proxy = proxyOfInit(init);
          failedProxies.push(proxy);
          throw Object.assign(new Error(`EPROTO via ${proxy ?? "none"}`), {
            code: "EPROTO",
          });
        },
      },
    );
    expect(doubleFailed.ok).toBe(false);
    expect(failedProxies).toHaveLength(2);
    if (!doubleFailed.ok) {
      expect(doubleFailed.failureKind).toBe("network");
      expect(doubleFailed.detail).not.toContain("secretPass99");
      expect(doubleFailed.detail).not.toContain("orig1234");
      expect(doubleFailed.detail).not.toContain("_session-");
      const rotatedSession =
        failedProxies[1]?.match(/_session-([a-z0-9]+)/)?.[1] ?? "";
      expect(rotatedSession.length).toBeGreaterThan(0);
      expect(doubleFailed.detail).not.toContain(rotatedSession);
    }

    // When the initial proxy URL has no _session- suffix, redacting the rotated URL first
    // ensures the rotated _session-<id> suffix cannot survive password-prefix redaction.
    const noInitialSessionProxies: Array<string | undefined> = [];
    const noInitialSessionFailed = await executeEngineFetch(
      {
        transport: "proxy",
        url: "https://yard.test/inventory",
        method: "GET",
        headers: {},
        timeoutMs: 5_000,
        maxBodyBytes: 2048,
      },
      {
        proxyUrl:
          "http://proxyuser:secretPass99@core-residential.evomi.com:1000",
        fetchImpl: async (_input, init) => {
          const proxy = proxyOfInit(init);
          noInitialSessionProxies.push(proxy);
          throw Object.assign(new Error(`EPROTO via ${proxy ?? "none"}`), {
            code: "EPROTO",
          });
        },
      },
    );
    expect(noInitialSessionFailed.ok).toBe(false);
    expect(noInitialSessionProxies).toHaveLength(2);
    if (!noInitialSessionFailed.ok) {
      expect(noInitialSessionFailed.failureKind).toBe("network");
      expect(noInitialSessionFailed.detail).not.toContain("secretPass99");
      expect(noInitialSessionFailed.detail).not.toContain("_session-");
      const rotatedSession =
        noInitialSessionProxies[1]?.match(/_session-([a-z0-9]+)/)?.[1] ?? "";
      expect(rotatedSession.length).toBeGreaterThan(0);
      expect(noInitialSessionFailed.detail).not.toContain(rotatedSession);
    }
  });

  test("decodes text/HTML/x-json with non-fatal UTF-8 on single bad byte, keeps base64 for binary, and enforces 20 MiB binary / 24 MiB text RPC caps", async () => {
    expect(MAX_ENGINE_FETCH_RESPONSE_BYTES).toBe(24 * 1024 * 1024);
    expect(MAX_ENGINE_FETCH_BINARY_RESPONSE_BYTES).toBe(20 * 1024 * 1024);

    // Text/HTML/application/x-json with valid UTF-8 ("café — ®") plus one bad byte (0xff):
    // must decode with non-fatal UTF-8 so multi-byte characters stay intact and only 0xff becomes U+FFFD.
    const utf8Good = Buffer.from("café — ® ", "utf8");
    const withSingleBadByte = Buffer.concat([
      utf8Good,
      Buffer.from([0xff]),
      Buffer.from(" ok", "utf8"),
    ]);

    for (const ct of ["text/html; charset=utf-8", "application/x-json", ""]) {
      const textRes = await executeEngineFetch(
        {
          transport: "http",
          url: "https://yard.test/mixed-utf8",
          method: "GET",
          headers: {},
          timeoutMs: 5_000,
          maxBodyBytes: 1024,
        },
        {
          fetchImpl: async () =>
            new Response(
              withSingleBadByte,
              ct.length > 0
                ? { status: 200, headers: { "content-type": ct } }
                : { status: 200 },
            ),
        },
      );
      expect(textRes.ok).toBe(true);
      if (textRes.ok) {
        expect(textRes.bodyEncoding).toBe("utf8");
        expect(textRes.body).toBe("café — ® \uFFFD ok");
      }
    }

    // windows-1252 / iso-8859-1 byte 0xe9 ("é") decodes to proper Unicode text.
    const latinRes = await executeEngineFetch(
      {
        transport: "http",
        url: "https://yard.test/latin",
        method: "GET",
        headers: {},
        timeoutMs: 5_000,
        maxBodyBytes: 1024,
      },
      {
        fetchImpl: async () =>
          new Response(new Uint8Array([0x63, 0x61, 0x66, 0xe9]), {
            status: 200,
            headers: { "content-type": "text/html; charset=iso-8859-1" },
          }),
      },
    );
    expect(latinRes.ok).toBe(true);
    if (latinRes.ok) {
      expect(latinRes.body).toBe("café");
      expect(latinRes.bodyEncoding).toBe("utf8");
    }

    // Structured +json / +xml MIME types (e.g. application/ld+json, application/vnd.api+json,
    // application/rss+xml) must decode as UTF-8 text so multi-byte characters like "Citroën"
    // are never base64-encoded and latin1-garbled.
    const structuredBodies: ReadonlyArray<readonly [string, string]> = [
      ["application/ld+json", '{"@type":"Product","brand":{"name":"Citroën"}}'],
      [
        "application/vnd.api+json; charset=utf-8",
        '{"data":{"attributes":{"make":"Citroën"}}}',
      ],
      [
        "application/rss+xml",
        "<rss><channel><title>Citroën</title></channel></rss>",
      ],
    ];

    for (const [contentType, payload] of structuredBodies) {
      const res = await executeEngineFetch(
        {
          transport: "http",
          url: "https://yard.test/structured",
          method: "GET",
          headers: {},
          timeoutMs: 5_000,
          maxBodyBytes: 1024,
        },
        {
          fetchImpl: async () =>
            new Response(Buffer.from(payload, "utf8"), {
              status: 200,
              headers: { "content-type": contentType },
            }),
        },
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.bodyEncoding).toBe("utf8");
        expect(res.body).toBe(payload);
        expect(res.body).toContain("Citroën");
      }
    }

    // Binary image bytes travel losslessly as base64.
    const rawPng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff,
    ]);
    const binRes = await executeEngineFetch(
      {
        transport: "http",
        url: "https://yard.test/photo.png",
        method: "GET",
        headers: {},
        timeoutMs: 5_000,
        maxBodyBytes: 1024,
      },
      {
        fetchImpl: async () =>
          new Response(rawPng, {
            status: 200,
            headers: { "content-type": "image/png" },
          }),
      },
    );
    expect(binRes.ok).toBe(true);
    if (binRes.ok) {
      expect(binRes.bodyEncoding).toBe("base64");
      expect(new Uint8Array(Buffer.from(binRes.body, "base64"))).toEqual(
        rawPng,
      );
    }

    // Binary payload exceeding 20 MiB is rejected with truncated even when req.maxBodyBytes is 25 MiB.
    const over20MiB = new Uint8Array(
      MAX_ENGINE_FETCH_BINARY_RESPONSE_BYTES + 1024,
    );
    const oversizedBin = await executeEngineFetch(
      {
        transport: "http",
        url: "https://yard.test/huge.pdf",
        method: "GET",
        headers: {},
        timeoutMs: 5_000,
        maxBodyBytes: 25 * 1024 * 1024,
      },
      {
        fetchImpl: async () =>
          new Response(over20MiB, {
            status: 200,
            headers: { "content-type": "application/pdf" },
          }),
      },
    );
    expect(oversizedBin.ok).toBe(false);
    if (!oversizedBin.ok) {
      expect(oversizedBin.failureKind).toBe("truncated");
    }
  });

  test("POST /engine/fetch enforces secret auth and rejects proxy transport on HTTP worker (disallowedSources set)", async () => {
    const handler = createIngestionContainerHandler({
      secret: "test-secret",
      disallowedSources: new Set(["joliet"]),
    });

    const unauth = await handler(
      new Request("http://ingestion-http-runner/engine/fetch", {
        method: "POST",
        body: JSON.stringify({}),
      }),
    );
    expect(unauth.status).toBe(401);

    const blockedProxy = await handler(
      new Request("http://ingestion-http-runner/engine/fetch", {
        method: "POST",
        headers: {
          authorization: "Bearer test-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          transport: "proxy",
          url: "https://yard.test/inventory",
          method: "GET",
          headers: {},
          timeoutMs: 5_000,
          maxBodyBytes: 2048,
        }),
      }),
    );
    expect(blockedProxy.status).toBe(400);
    expect(await blockedProxy.text()).toContain("IngestionContainer");
  });

  test("returns bodyless-Location 307 challenge responses when allowedStatuses permits 307 and preserves binaryBody without Content-Type", async () => {
    const parsed = parseEngineFetchRequest({
      transport: "http",
      url: "https://wegotused.com/inventory",
      method: "GET",
      headers: {},
      timeoutMs: 5_000,
      maxBodyBytes: 65_536,
      followRedirects: false,
      allowedStatuses: [307, 403],
    });
    expect(parsed).not.toBeNull();
    if (parsed === null) throw new Error("Expected parsed 307 request");
    expect(parsed.allowedStatuses).toEqual([307, 403]);

    // Invalid allowedStatuses entries are rejected.
    expect(
      parseEngineFetchRequest({
        transport: "http",
        url: "https://wegotused.com/inventory",
        method: "GET",
        headers: {},
        timeoutMs: 5_000,
        maxBodyBytes: 65_536,
        allowedStatuses: [999],
      }),
    ).toBeNull();

    const challengeHtml = "<html><script>S='sucuri';</script></html>";
    const challengeRes = await executeEngineFetch(parsed, {
      fetchImpl: async () =>
        new Response(challengeHtml, {
          status: 307,
          headers: { "content-type": "text/html" },
        }),
    });
    expect(challengeRes.ok).toBe(true);
    if (challengeRes.ok) {
      expect(challengeRes.status).toBe(307);
      expect(challengeRes.body).toBe(challengeHtml);
      expect(challengeRes.bodyEncoding).toBe("utf8");
    }

    // binaryBody: true returns lossless base64 even when the origin omits Content-Type.
    const rawPdf = new Uint8Array([
      0x25, 0x50, 0x44, 0x46, 0x2d, 0x80, 0xff, 0x0a,
    ]);
    const binParsed = parseEngineFetchRequest({
      transport: "http",
      url: "http://picapartyard.com/inventory.pdf",
      method: "GET",
      headers: {},
      timeoutMs: 5_000,
      maxBodyBytes: 65_536,
      binaryBody: true,
    });
    expect(binParsed).not.toBeNull();
    if (binParsed === null) throw new Error("Expected parsed binary request");
    expect(binParsed.binaryBody).toBe(true);

    const binRes = await executeEngineFetch(binParsed, {
      fetchImpl: async () => new Response(rawPdf, { status: 200 }),
    });
    expect(binRes.ok).toBe(true);
    if (binRes.ok) {
      expect(binRes.bodyEncoding).toBe("base64");
      expect(binRes.bytes).toBe(rawPdf.byteLength);
      expect(new Uint8Array(Buffer.from(binRes.body, "base64"))).toEqual(
        rawPdf,
      );
    }
  });
});

describe("refused proxy sessions", () => {
  const proxyUrl = "http://proxyuser:secretPass99@rp.evomi.com:1000";

  async function run(
    sessionId: string,
    statuses: readonly number[],
    overrides: {
      readonly method?: "GET" | "POST";
      readonly headers?: Record<string, string>;
      readonly proxy?: string;
    } = {},
  ) {
    const sent: Array<string | undefined> = [];
    const result = await executeEngineFetch(
      {
        transport: "proxy",
        url: "https://yard.test/inventory",
        method: overrides.method ?? "GET",
        headers: {},
        timeoutMs: 5_000,
        maxBodyBytes: 2048,
        sessionId,
      },
      {
        proxyUrl: overrides.proxy ?? proxyUrl,
        refusalDelayMs: 0,
        fetchImpl: async (_input, init) => {
          sent.push(proxyOfInit(init));
          return new Response("page", {
            status: statuses[sent.length - 1] ?? 403,
            headers: overrides.headers ?? {},
          });
        },
      },
    );
    return { status: result.ok ? result.status : null, sent };
  }

  test("retries a 403 once on a fresh session and keeps it for later reads", async () => {
    const first = await run("refused01", [403, 200]);
    expect(first.status).toBe(200);
    expect(first.sent).toHaveLength(2);
    expect(first.sent[1]).not.toBe(first.sent[0]);

    const later = await run("refused01", [200]);
    expect(later.sent).toEqual([first.sent[1]]);
  });

  test("returns the second 403 and never rotates that session again", async () => {
    const first = await run("refused02", [403, 403]);
    expect(first.status).toBe(403);
    expect(first.sent).toHaveLength(2);

    const later = await run("refused02", [403]);
    expect(later.status).toBe(403);
    expect(later.sent).toEqual([first.sent[1]]);
  });

  test.each<{ name: string; overrides: Parameters<typeof run>[2] }>([
    { name: "a POST", overrides: { method: "POST" } },
    {
      name: "a challenge",
      overrides: { headers: { "cf-mitigated": "challenge" } },
    },
    { name: "a stated wait", overrides: { headers: { "retry-after": "60" } } },
    {
      name: "a proxy without sessions",
      overrides: { proxy: "http://u:p@proxy.test:1000" },
    },
  ])("does not resend $name", async ({ overrides }) => {
    const result = await run("refused03", [403], overrides);
    expect(result.status).toBe(403);
    expect(result.sent).toHaveLength(1);
  });
});

describe("refused proxy sessions safety", () => {
  async function run(
    sessionId: string,
    overrides: { allowedStatuses?: number[]; refusalDelayMs?: number },
  ) {
    const events: string[] = [];
    const result = await executeEngineFetch(
      {
        transport: "proxy",
        url: "https://yard.test/inventory",
        method: "GET",
        headers: {},
        timeoutMs: 1_000,
        maxBodyBytes: 2048,
        sessionId,
        ...(overrides.allowedStatuses
          ? { allowedStatuses: overrides.allowedStatuses }
          : {}),
      },
      {
        proxyUrl: "http://proxyuser:secretPass99@rp.evomi.com:1000",
        refusalDelayMs: overrides.refusalDelayMs ?? 0,
        fetchImpl: async () => {
          events.push("send");
          if (events.length > 1) return new Response("page");
          const body = new ReadableStream({
            start: (controller) => {
              if (overrides.allowedStatuses) controller.close();
            },
            cancel: () => {
              events.push("cancelled");
            },
          });
          return new Response(body, { status: 403 });
        },
      },
    );
    return { status: result.ok ? result.status : null, events };
  }

  test("releases the refused body before resending", async () => {
    const { status, events } = await run("safety001", {});
    expect(status).toBe(200);
    expect(events).toEqual(["send", "cancelled", "send"]);
  });

  test("does not resend an allowed 403", async () => {
    const { status, events } = await run("safety002", {
      allowedStatuses: [403],
    });
    expect(status).toBe(403);
    expect(events).toEqual(["send"]);
  });

  test("keeps the 403 when there is no time left to resend", async () => {
    const result = await executeEngineFetch(
      {
        transport: "proxy",
        url: "https://yard.test/inventory",
        method: "GET",
        headers: {},
        timeoutMs: 1_000,
        maxBodyBytes: 2048,
        sessionId: "safety003",
      },
      {
        proxyUrl: "http://proxyuser:secretPass99@rp.evomi.com:1000",
        refusalDelayMs: 2_000,
        fetchImpl: async () => new Response("refused", { status: 403 }),
      },
    );
    expect(result.ok && result.status).toBe(403);
  });
});
