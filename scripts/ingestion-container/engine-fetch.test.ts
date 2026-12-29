import { describe, expect, test } from "bun:test";
import type { BunProxyRequestInit } from "../../src/server/ingestion/ingestion-proxy";
import {
  executeEngineFetch,
  isBlockedEngineFetchUrl,
  MAX_ENGINE_FETCH_RESPONSE_BYTES,
  parseEngineFetchRequest,
} from "./engine-fetch";
import { createIngestionContainerHandler } from "./server";

function proxyOfInit(init: RequestInit | undefined): string | undefined {
  if (init === undefined || !("proxy" in init)) return undefined;
  const candidate = (init as BunProxyRequestInit).proxy;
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
      "http://192.168.1.1/admin",
      "http://100.64.0.1/cgnat",
      "http://[::1]/secret",
      "http://[::ffff:127.0.0.1]/secret",
      "http://[fe80::1]/link-local",
      "http://[fc00::1]/ula",
      "http://metadata.google.internal/computeMetadata/v1/",
    ]) {
      expect(isBlockedEngineFetchUrl(blocked)).toBe(true);
    }

    expect(
      isBlockedEngineFetchUrl("https://www.jolietupullit.com/inventory"),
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
        proxyUrl: "http://proxyuser:p%40ss%21word@rp.evomi.com:1000",
        fetchImpl: async () => {
          throw new Error(
            "Tunnel failed: encoded=p%40ss!word_session-sticky42 raw=p@ss!word_session-sticky42",
          );
        },
      },
    );

    expect(errRes.ok).toBe(false);
    if (!errRes.ok) {
      expect(errRes.failureKind).toBe("network");
      expect(errRes.detail).not.toContain("p%40ss");
      expect(errRes.detail).not.toContain("p@ss");
      expect(errRes.detail).not.toContain("sticky42");
    }
  });

  test("preserves non-UTF-8 charset text and binary payloads losslessly and enforces the 24 MiB DO RPC cap", async () => {
    expect(MAX_ENGINE_FETCH_RESPONSE_BYTES).toBe(24 * 1024 * 1024);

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
});
