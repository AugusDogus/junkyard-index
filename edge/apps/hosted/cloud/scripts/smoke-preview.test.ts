import { expect, test } from "bun:test";
import { PREVIEW_SMOKE_PATHS, smokeCheckPreview } from "./smoke-preview.ts";

const PREVIEW_URL = "https://preview-pr-1355.augusdogus.workers.dev";
const CUSTOM_OG_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const FALLBACK_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9]);

function previewResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "x-robots-tag": "noindex, nofollow" },
  });
}

test("smokeCheckPreview passes when all routes return 200 with noindex, /api/auth/ok is ok:true, and OG PNG differs from fallback", async () => {
  const seenPaths: string[] = [];

  await smokeCheckPreview(PREVIEW_URL, {
    sleepImpl: async () => {},
    log: () => {},
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      const path = parsed.pathname + parsed.search;
      seenPaths.push(path);

      if (path === "/api/auth/ok") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-robots-tag": "noindex, nofollow",
          },
        });
      }

      if (path === "/og/v1/make/ford.png") {
        return new Response(CUSTOM_OG_PNG, {
          status: 200,
          headers: {
            "content-type": "image/png",
            "x-robots-tag": "noindex, nofollow",
          },
        });
      }

      if (path === "/social-card-v2.png") {
        return new Response(FALLBACK_PNG, {
          status: 200,
          headers: {
            "content-type": "image/png",
            "x-robots-tag": "noindex, nofollow",
          },
        });
      }

      return previewResponse("ok", 200);
    },
  });

  expect(seenPaths).toEqual(["/", ...PREVIEW_SMOKE_PATHS, "/social-card-v2.png"]);
});

test("smokeCheckPreview fails when /og/v1/make/ford.png returns the shared fallback card or non-PNG content", async () => {
  await expect(
    smokeCheckPreview(PREVIEW_URL, {
      paths: ["/og/v1/make/ford.png"],
      sleepImpl: async () => {},
      log: () => {},
      fetchImpl: async (url) => {
        const path = new URL(url).pathname;

        if (path === "/") return previewResponse("ok", 200);

        return new Response(FALLBACK_PNG, {
          status: 200,
          headers: {
            "content-type": "image/png",
            "x-robots-tag": "noindex, nofollow",
          },
        });
      },
    }),
  ).rejects.toThrow("not the shared /social-card-v2.png fallback");

  await expect(
    smokeCheckPreview(PREVIEW_URL, {
      paths: ["/og/v1/make/ford.png"],
      sleepImpl: async () => {},
      log: () => {},
      fetchImpl: async (url) => {
        const path = new URL(url).pathname;

        if (path === "/") return previewResponse("ok", 200);

        return new Response("<html>error</html>", {
          status: 200,
          headers: {
            "content-type": "text/html",
            "x-robots-tag": "noindex, nofollow",
          },
        });
      },
    }),
  ).rejects.toThrow("Expected preview /og/v1/make/ford.png to return image/png");
});

test("smokeCheckPreview retries transient workers.dev 404 without x-robots-tag beyond 4 attempts", async () => {
  let searchAttempts = 0;
  const sleeps: number[] = [];

  await smokeCheckPreview(PREVIEW_URL, {
    paths: ["/", "/search"],
    propagationMaxAttempts: 10,
    propagationIntervalMs: 3_000,
    appErrorMaxAttempts: 4,
    appErrorIntervalMs: 2_000,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
    },
    log: () => {},
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;

      if (path === "/search") {
        searchAttempts += 1;

        // Reproduces Cloudflare edge propagation returning bare 404 (no x-robots-tag)
        // for >4 attempts even after `/` already answered 200.
        if (searchAttempts <= 6) {
          return new Response("Not Found", { status: 404 });
        }
      }

      return previewResponse("ok", 200);
    },
  });

  expect(searchAttempts).toBe(7);
  expect(sleeps).toEqual([3_000, 3_000, 3_000, 3_000, 3_000, 3_000]);
});

test("smokeCheckPreview retries transient root 404 and fetch errors across readiness and path checks", async () => {
  let rootAttempts = 0;

  await smokeCheckPreview(`${PREVIEW_URL}/`, {
    paths: ["/"],
    readyMaxAttempts: 5,
    propagationMaxAttempts: 6,
    sleepImpl: async () => {},
    log: () => {},
    fetchImpl: async () => {
      rootAttempts += 1;

      if (rootAttempts === 1) throw new Error("socket hang up");

      if (rootAttempts === 2) return new Response("Not Found", { status: 404 });

      if (rootAttempts === 3) return previewResponse("ok", 200);

      // Readiness passed on attempt 3, then path check hits transient edge 404 on attempts 4-7.
      if (rootAttempts <= 7) return new Response("Not Found", { status: 404 });

      return previewResponse("ok", 200);
    },
  });

  expect(rootAttempts).toBe(8);
});

test("smokeCheckPreview fails fast when the preview Worker itself returns 404 with noindex", async () => {
  let searchAttempts = 0;
  const sleeps: number[] = [];

  await expect(
    smokeCheckPreview(PREVIEW_URL, {
      paths: ["/search"],
      propagationMaxAttempts: 20,
      propagationIntervalMs: 3_000,
      appErrorMaxAttempts: 3,
      appErrorIntervalMs: 2_000,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      log: () => {},
      fetchImpl: async (url) => {
        const path = new URL(url).pathname;

        if (path === "/") return previewResponse("ok", 200);

        searchAttempts += 1;

        return previewResponse("missing page", 404);
      },
    }),
  ).rejects.toThrow("Preview check failed for /search: HTTP 404");

  expect(searchAttempts).toBe(3);
  expect(sleeps).toEqual([2_000, 2_000]);
});

test("smokeCheckPreview fails immediately if /api/auth/ok returns ok:false", async () => {
  let authAttempts = 0;

  await expect(
    smokeCheckPreview(PREVIEW_URL, {
      paths: ["/api/auth/ok"],
      sleepImpl: async () => {},
      log: () => {},
      fetchImpl: async (url) => {
        const path = new URL(url).pathname;

        if (path === "/") return previewResponse("ok", 200);

        authAttempts += 1;

        return new Response(JSON.stringify({ ok: false }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-robots-tag": "noindex, nofollow",
          },
        });
      },
    }),
  ).rejects.toThrow("Expected preview /api/auth/ok to return ok:true");

  expect(authAttempts).toBe(1);
});

test("smokeCheckPreview caps persistent Worker 5xx with noindex at appErrorMaxAttempts", async () => {
  let worker5xxAttempts = 0;
  const sleeps: number[] = [];

  await expect(
    smokeCheckPreview(PREVIEW_URL, {
      paths: ["/search"],
      propagationMaxAttempts: 20,
      propagationIntervalMs: 3_000,
      appErrorMaxAttempts: 4,
      appErrorIntervalMs: 2_000,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      log: () => {},
      fetchImpl: async (url) => {
        const path = new URL(url).pathname;

        if (path === "/") return previewResponse("ok", 200);

        worker5xxAttempts += 1;

        return previewResponse("worker failure", 503);
      },
    }),
  ).rejects.toThrow("Preview check failed for /search: HTTP 503");

  expect(worker5xxAttempts).toBe(4);
  expect(sleeps).toEqual([2_000, 2_000, 2_000]);
});

test("smokeCheckPreview retries bare Cloudflare 503 without noindex beyond appErrorMaxAttempts", async () => {
  let edge503Attempts = 0;

  await smokeCheckPreview(PREVIEW_URL, {
    paths: ["/search"],
    propagationMaxAttempts: 10,
    propagationIntervalMs: 3_000,
    appErrorMaxAttempts: 4,
    appErrorIntervalMs: 2_000,
    sleepImpl: async () => {},
    log: () => {},
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;

      if (path === "/") return previewResponse("ok", 200);

      edge503Attempts += 1;

      if (edge503Attempts <= 6) {
        return new Response("Service Unavailable", { status: 503 });
      }

      return previewResponse("ok", 200);
    },
  });

  expect(edge503Attempts).toBe(7);
});
