import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Fiber, Result } from "effect";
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
        challengePolicy: "defer",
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

  test("disables curl URL globbing for literal [1-3] and kills child curl process on Effect fiber interruption", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "curl-harden-test-"));
    tempDirs.push(tempRoot);

    const seenPaths: string[] = [];
    let stalledAborted = false;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        seenPaths.push(`${url.pathname}${url.search}`);

        if (url.pathname === "/stall") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                req.signal.addEventListener("abort", () => {
                  stalledAborted = true;

                  try {
                    controller.close();
                  } catch {
                    // Stream already closed.
                  }
                });
              },
            }),
            { status: 200, headers: { "content-type": "text/plain" } },
          );
        }

        return new Response("literal-ok", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      },
    });

    try {
      const origin = server.url.origin;
      const adapter = createCurlTransportAdapter({ temporaryRoot: tempRoot });

      // 1. Literal [1-3] and {a,b} arrive intact as a single request (no curl glob expansion)
      const literalUrl = `${origin}/items?range=[1-3]&set={a,b}`;

      const literalRes = await Effect.runPromise(
        adapter.send({
          url: literalUrl,
          method: "GET",
          headers: {},
          timeoutMs: 5_000,
          maxBodyBytes: 65_536,
          signal: new AbortController().signal,
          followRedirects: false,
        }),
      );

      expect(literalRes.status).toBe(200);
      expect(literalRes.body).toBe("literal-ok");
      expect(seenPaths).toEqual(["/items?range=[1-3]&set={a,b}"]);

      // 2. Interrupting the Effect fiber kills the in-flight curl child immediately
      const startedAt = Date.now();

      const fiber = Effect.runFork(
        adapter.send({
          url: `${origin}/stall`,
          method: "GET",
          headers: {},
          timeoutMs: 30_000,
          maxBodyBytes: 65_536,
          signal: new AbortController().signal,
          followRedirects: false,
        }),
      );

      // Give curl a brief moment to connect to /stall before interrupting the fiber
      await new Promise((r) => setTimeout(r, 150));
      await Effect.runPromise(Fiber.interrupt(fiber));
      const elapsedMs = Date.now() - startedAt;

      expect(elapsedMs).toBeLessThan(3_000);
      // Wait briefly for server socket close notification and temp-dir cleanup
      await new Promise((r) => setTimeout(r, 100));
      expect(stalledAborted).toBe(true);
      expect(readdirSync(tempRoot)).toEqual([]);
    } finally {
      server.stop(true);
    }
  });
});
