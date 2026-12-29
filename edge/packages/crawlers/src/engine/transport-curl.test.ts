import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { EngineLimits } from "./limits.ts";
import type { PageRequest, SiteConfig } from "./public.ts";
import {
  EngineTransport,
  TransportFailure,
  createChunkTransportSession,
  type TransportRegistry,
} from "./transport.ts";
import { createCurlTransportAdapter } from "./transport-curl.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("createCurlTransportAdapter", () => {
  test("carries cookies across requests, classifies Cloudflare 403 challenges, blocks redirects, enforces maxBodyBytes, and cleans temp dirs", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "curl-adapter-test-"));
    tempDirs.push(tempRoot);

    const seenCookies: (string | null)[] = [];
    const seenUa: (string | null)[] = [];

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        seenCookies.push(req.headers.get("cookie"));
        seenUa.push(req.headers.get("user-agent"));

        if (url.pathname === "/bootstrap") {
          const headers = new Headers({ "content-type": "application/json" });
          headers.append("set-cookie", "a=1; Path=/");
          headers.append("set-cookie", "b=2; Path=/");

          return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
        }

        if (url.pathname === "/page") {
          return new Response("<html><body>ok</body></html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=UTF-8", "cf-cache-status": "DYNAMIC" },
          });
        }

        if (url.pathname === "/challenge") {
          return new Response("challenge", {
            status: 403,
            headers: { "cf-mitigated": "challenge", "retry-after": "600" },
          });
        }

        if (url.pathname === "/redirect") {
          return new Response(null, {
            status: 302,
            headers: { location: "/page" },
          });
        }

        if (url.pathname === "/large") {
          return new Response("x".repeat(400_000), {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }

        return new Response("not found", { status: 404 });
      },
    });

    try {
      const origin = server.url.origin;
      const adapter = createCurlTransportAdapter({ temporaryRoot: tempRoot });
      expect(adapter.kind).toBe("curl");

      const transports: TransportRegistry = {
        adapters: new Map([["curl", adapter]]),
      };

      const site: SiteConfig = {
        baseUrl: origin,
        platform: "pyp",
        transport: "curl",
        limits: {
          spacingMs: { value: 0, reason: "Zero spacing for loopback unit test." },
          maxBodyBytes: { value: 262_144, reason: "256 KiB cap for truncation unit test." },
        },
      };

      const limits = await Effect.runPromise(EngineLimits.resolve(site.limits));
      const session = createChunkTransportSession(Date.now());

      const runPage = (page: PageRequest) =>
        Effect.runPromise(
          Effect.result(
            EngineTransport.executePage({
              site,
              page,
              limits,
              transports,
              session,
              now: () => Date.now(),
              sleep: () => Effect.void,
            }),
          ),
        );

      // 1. Bootstrap sets two Set-Cookie headers
      const bootRes = await runPage({
        key: "boot",
        kind: "directory",
        url: `${origin}/bootstrap`,
        expectedMime: "application/json",
        followRedirects: false,
      });

      expect(Result.isSuccess(bootRes)).toBe(true);

      if (Result.isSuccess(bootRes)) {
        expect(bootRes.success.status).toBe(200);
        expect(JSON.parse(bootRes.success.body)).toEqual({ ok: true });
      }

      // 2. Subsequent page receives both cookies captured from bootstrap
      const pageRes = await runPage({
        key: "page",
        kind: "listing",
        url: `${origin}/page`,
        expectedMime: "text/html",
        followRedirects: false,
      });

      expect(Result.isSuccess(pageRes)).toBe(true);
      expect(seenCookies[1]).toContain("a=1");
      expect(seenCookies[1]).toContain("b=2");
      expect(seenUa[1]).toContain("Mozilla/5.0");

      // 3. 403 cf-mitigated: challenge classifies as TransportFailure.Challenge with Retry-After
      const challengeRes = await runPage({
        key: "challenge",
        kind: "listing",
        url: `${origin}/challenge`,
        expectedMime: "text/html",
        followRedirects: false,
      });

      expect(Result.isFailure(challengeRes)).toBe(true);

      if (Result.isFailure(challengeRes)) {
        expect(TransportFailure.$is("Challenge")(challengeRes.failure)).toBe(true);

        if (TransportFailure.$is("Challenge")(challengeRes.failure)) {
          expect(challengeRes.failure.retryAfterMs).toBe(600_000);
        }
      }

      // 4. followRedirects: false blocks 302
      const redirectRes = await runPage({
        key: "redirect",
        kind: "listing",
        url: `${origin}/redirect`,
        expectedMime: "text/html",
        followRedirects: false,
      });

      expect(Result.isFailure(redirectRes)).toBe(true);

      if (Result.isFailure(redirectRes)) {
        expect(TransportFailure.$is("HttpError")(redirectRes.failure)).toBe(true);
      }

      // 5. maxBodyBytes enforces TruncatedBody
      const largeRes = await runPage({
        key: "large",
        kind: "listing",
        url: `${origin}/large`,
        expectedMime: "text/html",
        followRedirects: false,
      });

      expect(Result.isFailure(largeRes)).toBe(true);

      if (Result.isFailure(largeRes)) {
        expect(TransportFailure.$is("TruncatedBody")(largeRes.failure)).toBe(true);
      }

      // Temp directories cleaned up after every request
      expect(readdirSync(tempRoot)).toEqual([]);
    } finally {
      server.stop(true);
    }
  });
});
