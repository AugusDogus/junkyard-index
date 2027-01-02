import { createHash } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Art } from "@junkyard-index/marketing/stand-in/page-art";
import { R2Error, type ReadBucketClient } from "alchemy/Cloudflare/R2";
import { describe, expect, test } from "bun:test";
import { Effect, Fiber, Result, Stream } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { TestClock } from "effect/testing";
import {
  readDonorPhoto,
  readDonorPhotoReference,
  type DonorPhotoWriter,
} from "../photos/donor-photo-write.ts";
import { preservedPhotoResponse, type DonorPhotoReader } from "../photos/photo-response.ts";
import { unsubscribeResponse } from "../subscriptions/unsubscribe-route.ts";
import { snapshotReader } from "../yard-snapshots/stored-object.ts";
import { readPageArt } from "./drawing-art.ts";
import { recoverDashboardAsset } from "./read-dashboard-asset.ts";
import { fetchSiteAsset, fetchSiteAssetText, type SiteAssetsBinding } from "./site-asset.ts";
import { serveYardDocument } from "./yard-page-route.ts";
import { serveYardRedirect } from "./yard-redirect.ts";

const ORIGIN = new URL("https://junkyardindex.com/");

const YARD_SHELL =
  '<html><head><title>YARD_DOCUMENT_TITLE</title><meta name="robots" content="index, follow"><meta name="description" content="YARD_DOCUMENT_DESCRIPTION"><link rel="canonical" href="https://junkyardindex.com/YARD_CANONICAL_PATH"><meta property="og:image" content="YARD_DOCUMENT_IMAGE"><meta property="og:image:alt" content="YARD_DOCUMENT_IMAGE_ALT"></head><body><div data-yard-content></div></body></html>';

const UNSUBSCRIBE_SHELL =
  "<html><body><p>Stop alerts for JUNKYARD_ALERT_SEARCH_NAME?</p></body></html>";

const SAMPLE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const SAMPLE_HASH = createHash("sha256").update(SAMPLE_JPEG).digest("hex");

function trackedResponse(bodyText: string, status: number) {
  let cancelled = false;
  const bytes = new TextEncoder().encode(bodyText);

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });

  return {
    response: new Response(stream, { status }),
    wasCancelled: () => cancelled,
  };
}

const flushMicrotasks = Effect.promise(
  () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
);

function runWithAssetClock<A, E>(effect: Effect.Effect<A, E>) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(effect.pipe(Effect.result));

      for (const step of ["150 millis", "350 millis"] as const) {
        yield* flushMicrotasks;
        yield* TestClock.adjust(step);
      }

      yield* flushMicrotasks;

      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
}

describe("fetchSiteAsset shared transient retry", () => {
  test("retries transient 502 and 503 on GET/HEAD, cancels unused bodies, and uses redirect manual", async () => {
    for (const method of ["GET", "HEAD"] as const) {
      const seen: Array<{ readonly method: string; readonly redirect: string }> = [];
      const first = trackedResponse("bad gateway", 502);
      const second = trackedResponse("unavailable", 503);

      const assets: SiteAssetsBinding = {
        fetch: async (request) => {
          seen.push({ method: request.method, redirect: request.redirect });

          if (seen.length === 1) return first.response;

          if (seen.length === 2) return second.response;

          return new Response("ok", { status: 200 });
        },
      };

      const outcome = await runWithAssetClock(fetchSiteAsset(assets, ORIGIN, "/pricing", method));

      expect(Result.isSuccess(outcome)).toBe(true);

      if (Result.isSuccess(outcome)) {
        expect(outcome.success.status).toBe(200);
        expect(await outcome.success.text()).toBe("ok");
      }

      expect(seen).toEqual([
        { method, redirect: "manual" },
        { method, redirect: "manual" },
        { method, redirect: "manual" },
      ]);
      expect(first.wasCancelled()).toBe(true);
      expect(second.wasCancelled()).toBe(true);
    }
  });

  test("retries transient transport resets on GET/HEAD and recovers within bounded attempts", async () => {
    let attempts = 0;

    const assets: SiteAssetsBinding = {
      fetch: async () => {
        attempts += 1;

        if (attempts === 1) throw new Error("ECONNRESET");

        if (attempts === 2) return new Response("service unavailable", { status: 503 });

        return new Response("recovered", { status: 200 });
      },
    };

    const outcome = await runWithAssetClock(
      fetchSiteAsset(assets, ORIGIN, "/home/index.html", "GET"),
    );

    expect(Result.isSuccess(outcome)).toBe(true);

    if (Result.isSuccess(outcome)) {
      expect(outcome.success.status).toBe(200);
      expect(await outcome.success.text()).toBe("recovered");
    }

    expect(attempts).toBe(3);
  });

  test("fails with SiteAssetUnavailable after exhausting retries on persistent transport reset", async () => {
    let attempts = 0;

    const assets: SiteAssetsBinding = {
      fetch: async () => {
        attempts += 1;
        throw new Error("socket hang up");
      },
    };

    const outcome = await runWithAssetClock(
      fetchSiteAsset(assets, ORIGIN, "/home/index.html", "GET"),
    );

    expect(Result.isFailure(outcome)).toBe(true);
    expect(attempts).toBe(3);
  });

  test("returns final 503 after bounded 3 attempts and cancels earlier unused bodies", async () => {
    const bodies = [
      trackedResponse("first", 503),
      trackedResponse("second", 503),
      trackedResponse("third", 503),
    ] as const;

    let attempts = 0;

    const assets: SiteAssetsBinding = {
      fetch: async () => {
        const entry = bodies[attempts];
        attempts += 1;

        return entry ? entry.response : new Response("unexpected", { status: 500 });
      },
    };

    const outcome = await runWithAssetClock(
      fetchSiteAsset(assets, ORIGIN, "/home/index.html", "GET"),
    );

    expect(Result.isSuccess(outcome)).toBe(true);

    if (Result.isSuccess(outcome)) {
      expect(outcome.success.status).toBe(503);
      expect(await outcome.success.text()).toBe("third");
    }

    expect(attempts).toBe(3);
    expect(bodies[0].wasCancelled()).toBe(true);
    expect(bodies[1].wasCancelled()).toBe(true);
    expect(bodies[2].wasCancelled()).toBe(false);
  });

  test("never retries 4xx responses or non-GET/HEAD requests", async () => {
    let notFoundAttempts = 0;

    const notFoundAssets: SiteAssetsBinding = {
      fetch: async () => {
        notFoundAttempts += 1;

        return new Response("missing", { status: 404 });
      },
    };

    const notFound = await runWithAssetClock(
      fetchSiteAsset(notFoundAssets, ORIGIN, "/missing.html", "GET"),
    );

    expect(Result.isSuccess(notFound)).toBe(true);

    if (Result.isSuccess(notFound)) expect(notFound.success.status).toBe(404);
    expect(notFoundAttempts).toBe(1);

    let postStatusAttempts = 0;

    const postStatusAssets: SiteAssetsBinding = {
      fetch: async () => {
        postStatusAttempts += 1;

        return new Response("busy", { status: 503 });
      },
    };

    const postStatus = await runWithAssetClock(
      fetchSiteAsset(postStatusAssets, ORIGIN, "/submit", "POST"),
    );

    expect(Result.isSuccess(postStatus)).toBe(true);

    if (Result.isSuccess(postStatus)) expect(postStatus.success.status).toBe(503);
    expect(postStatusAttempts).toBe(1);

    let postResetAttempts = 0;

    const postResetAssets: SiteAssetsBinding = {
      fetch: async () => {
        postResetAttempts += 1;
        throw new Error("reset");
      },
    };

    const postReset = await runWithAssetClock(
      fetchSiteAsset(postResetAssets, ORIGIN, "/submit", "POST"),
    );

    expect(Result.isFailure(postReset)).toBe(true);
    expect(postResetAttempts).toBe(1);
  });

  test("fetchSiteAssetText cancels non-200 bodies and does not retry 404", async () => {
    const missing = trackedResponse("not found", 404);
    let attempts = 0;

    const assets: SiteAssetsBinding = {
      fetch: async () => {
        attempts += 1;

        return missing.response;
      },
    };

    const outcome = await runWithAssetClock(fetchSiteAssetText(assets, ORIGIN, "/missing.html"));

    expect(Result.isFailure(outcome)).toBe(true);
    expect(attempts).toBe(1);
    expect(missing.wasCancelled()).toBe(true);
  });
});

describe("newly-covered site asset routes", () => {
  test("unsubscribeResponse recovers from 502, 503, and network reset, and does not retry 404", async () => {
    const account = {
      unsubscribe: () =>
        Effect.succeed({ kind: "confirm" as const, name: "Ford <F-150> & Bronco" }),
    };

    const token = "a".repeat(64);

    const request = HttpServerRequest.fromWeb(
      new Request(`https://junkyardindex.com/unsubscribe?id=s1&token=${token}`, { method: "GET" }),
    );

    const first = trackedResponse("bad gateway", 502);
    let attempts = 0;

    const recoveringAssets: SiteAssetsBinding = {
      fetch: async (req) => {
        expect(new URL(req.url).pathname).toBe("/build-data/unsubscribe/confirm/index.html");
        attempts += 1;

        if (attempts === 1) return first.response;

        if (attempts === 2) throw new Error("network reset");

        return new Response(UNSUBSCRIBE_SHELL, { status: 200 });
      },
    };

    const recovered = await runWithAssetClock(
      unsubscribeResponse(account, recoveringAssets).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      ),
    );

    expect(Result.isSuccess(recovered)).toBe(true);

    if (Result.isSuccess(recovered)) {
      const web = HttpServerResponse.toWeb(recovered.success);
      expect(web.status).toBe(200);
      expect(await web.text()).toContain("Ford &lt;F-150&gt; &amp; Bronco");
    }

    expect(attempts).toBe(3);
    expect(first.wasCancelled()).toBe(true);

    const missing = trackedResponse("missing", 404);
    let notFoundAttempts = 0;

    const missingAssets: SiteAssetsBinding = {
      fetch: async () => {
        notFoundAttempts += 1;

        return missing.response;
      },
    };

    const failed = await runWithAssetClock(
      unsubscribeResponse(account, missingAssets).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      ),
    );

    expect(Result.isFailure(failed)).toBe(true);
    expect(notFoundAttempts).toBe(1);
    expect(missing.wasCancelled()).toBe(true);
  });

  test("serveYardDocument recovers from 502, 503, and network reset on yard shell and does not retry 404", async () => {
    const model = {
      title: "Pick-n-Pull Austin Inventory",
      description: "Live inventory in Austin, TX",
      canonical: "/junkyards/texas/pick-n-pull-austin",
      noIndexFollow: false,
      html: "<section>Yard</section>",
    };

    const first = trackedResponse("gateway", 502);
    let attempts = 0;

    const recoveringAssets: SiteAssetsBinding = {
      fetch: async (req) => {
        expect(new URL(req.url).pathname).toBe("/build-data/yard-shell/index.html");
        attempts += 1;

        if (attempts === 1) return first.response;

        if (attempts === 2) throw new Error("reset");

        return new Response(YARD_SHELL, { status: 200 });
      },
    };

    const recovered = await runWithAssetClock(
      serveYardDocument(recoveringAssets, ORIGIN, model, "GET"),
    );

    expect(Result.isSuccess(recovered)).toBe(true);

    if (Result.isSuccess(recovered)) {
      const web = HttpServerResponse.toWeb(recovered.success);
      expect(web.status).toBe(200);
      expect(await web.text()).toContain("<title>Pick-n-Pull Austin Inventory</title>");
    }

    expect(attempts).toBe(3);
    expect(first.wasCancelled()).toBe(true);

    const missing = trackedResponse("missing", 404);
    let notFoundAttempts = 0;

    const missingAssets: SiteAssetsBinding = {
      fetch: async () => {
        notFoundAttempts += 1;

        return missing.response;
      },
    };

    const failed = await runWithAssetClock(serveYardDocument(missingAssets, ORIGIN, model, "GET"));

    expect(Result.isFailure(failed)).toBe(true);
    expect(notFoundAttempts).toBe(1);
    expect(missing.wasCancelled()).toBe(true);
  });

  test("serveYardRedirect and readPageArt recover from transport reset and cancel 404 bodies", async () => {
    const location = "/junkyards/texas/houston/make/ford/model/focus";
    let redirectAttempts = 0;

    const redirectAssets: SiteAssetsBinding = {
      fetch: async () => {
        redirectAttempts += 1;

        if (redirectAttempts === 1) throw new Error("ECONNRESET");

        return new Response(YARD_SHELL, { status: 200 });
      },
    };

    const redirectOutcome = await runWithAssetClock(
      serveYardRedirect(
        Response.json(
          {
            title: "Ford Focus",
            description: "12 vehicles",
            canonical: location,
            noIndexFollow: true,
          },
          { status: 308, headers: { location } },
        ),
        redirectAssets,
        new URL("https://junkyardindex.com" + location),
        "GET",
      ),
    );

    expect(Result.isSuccess(redirectOutcome)).toBe(true);
    expect(redirectAttempts).toBe(2);

    const missingArt = trackedResponse("missing make art", 404);
    let baseAttempts = 0;
    let missingMakeAttempts = 0;

    const artAssets: SiteAssetsBinding = {
      fetch: async (req) => {
        const pathname = new URL(req.url).pathname;

        if (pathname === "/build-data/drawings/base.json") {
          baseAttempts += 1;

          if (baseAttempts === 1) throw new Error("reset");

          return new Response('{"base":"<b/>","suv":"<s/>"}', { status: 200 });
        }

        missingMakeAttempts += 1;

        return missingArt.response;
      },
    };

    const artOutcome = await runWithAssetClock(
      readPageArt(artAssets, ORIGIN, "unknownmake_a:suv", new Map<string, Art>()),
    );

    expect(Result.isSuccess(artOutcome)).toBe(true);
    expect(baseAttempts).toBe(2);
    expect(missingMakeAttempts).toBe(1);
    expect(missingArt.wasCancelled()).toBe(true);
  });
});

const r2Error = (message: string) => new R2Error({ message, cause: new Error(message) });

function makeR2Meta(key: string, size: number) {
  return {
    key,
    version: "1",
    size,
    etag: '"etag"',
    httpEtag: '"etag"',
    uploaded: new Date(0),
    storageClass: "Standard",
    checksums: { toJSON: () => ({}) },
    writeHttpMetadata: () => Effect.void,
  };
}

function makeR2Body(
  key: string,
  payload: Uint8Array,
  readBytes: () => Effect.Effect<Uint8Array, R2Error> = () => Effect.succeed(payload),
) {
  return {
    ...makeR2Meta(key, payload.byteLength),
    body: Stream.make(payload),
    bodyUsed: false,
    arrayBuffer: () => Effect.succeed(Uint8Array.from(payload).buffer),
    bytes: readBytes,
    text: () => Effect.succeed(new TextDecoder().decode(payload)),
    json: () => Effect.fail(r2Error("unused")),
    blob: () => Effect.fail(r2Error("unused")),
  };
}

describe("R2-backed asset read transient retry", () => {
  test("recoverDashboardAsset retries transient R2 head/get errors and never retries missing objects", async () => {
    const assetPath = "/_astro/app.12345678.js";
    let headAttempts = 0;
    let getAttempts = 0;

    const transientBucket: Pick<ReadBucketClient, "get" | "head"> = {
      head: () =>
        Effect.suspend(() => {
          headAttempts += 1;

          if (headAttempts === 1) return Effect.fail(r2Error("R2 transient head failure"));

          return Effect.succeed(makeR2Meta("v1" + assetPath, 42));
        }),
      get: () =>
        Effect.suspend(() => {
          getAttempts += 1;

          if (getAttempts === 1) return Effect.fail(r2Error("R2 transient get failure"));

          return Effect.succeed(makeR2Body("v1" + assetPath, new TextEncoder().encode("hello")));
        }),
    };

    const headBackfill = await runWithAssetClock(
      recoverDashboardAsset(
        assetPath,
        "HEAD",
        HttpServerResponse.empty({ status: 200 }),
        transientBucket,
      ),
    );

    expect(Result.isSuccess(headBackfill)).toBe(true);

    if (Result.isSuccess(headBackfill)) {
      expect(headBackfill.success.status).toBe(200);
      expect(headBackfill.success.headers["content-length"]).toBe("42");
    }

    expect(headAttempts).toBe(2);

    headAttempts = 0;

    const headRecovered = await runWithAssetClock(
      recoverDashboardAsset(
        assetPath,
        "HEAD",
        HttpServerResponse.empty({ status: 404 }),
        transientBucket,
      ),
    );

    expect(Result.isSuccess(headRecovered)).toBe(true);

    if (Result.isSuccess(headRecovered)) {
      expect(headRecovered.success.status).toBe(200);
      expect(headRecovered.success.headers["content-length"]).toBe("42");
    }

    expect(headAttempts).toBe(2);

    const getRecovered = await runWithAssetClock(
      recoverDashboardAsset(
        assetPath,
        "GET",
        HttpServerResponse.empty({ status: 404 }),
        transientBucket,
      ),
    );

    expect(Result.isSuccess(getRecovered)).toBe(true);

    if (Result.isSuccess(getRecovered)) {
      expect(getRecovered.success.status).toBe(200);
      expect(await HttpServerResponse.toWeb(getRecovered.success).text()).toBe("hello");
    }

    expect(getAttempts).toBe(2);

    let missingGetAttempts = 0;

    const missingBucket: Pick<ReadBucketClient, "get" | "head"> = {
      head: () => Effect.succeed(null),
      get: () =>
        Effect.sync(() => {
          missingGetAttempts += 1;

          return null;
        }),
    };

    const missingOutcome = await runWithAssetClock(
      recoverDashboardAsset(
        assetPath,
        "GET",
        HttpServerResponse.empty({ status: 404 }),
        missingBucket,
      ),
    );

    expect(Result.isSuccess(missingOutcome)).toBe(true);

    if (Result.isSuccess(missingOutcome)) expect(missingOutcome.success.status).toBe(404);
    expect(missingGetAttempts).toBe(1);
  });

  test("preservedPhotoResponse retries transient R2 get and bytes resets without retrying missing objects", async () => {
    const photoPath = `/api/inventory-photos/${SAMPLE_HASH}`;
    const request = HttpServerRequest.fromWeb(new Request(`https://junkyardindex.com${photoPath}`));
    let getAttempts = 0;

    const flakyBucket: DonorPhotoReader = {
      get: () =>
        Effect.suspend(() => {
          getAttempts += 1;

          if (getAttempts === 1) return Effect.fail(new Error("R2 connection reset"));

          return Effect.succeed({
            size: SAMPLE_JPEG.byteLength,
            httpMetadata: { contentType: "image/jpeg" },
            bytes: () =>
              getAttempts === 2
                ? Effect.fail(new Error("R2 body stream reset"))
                : Effect.succeed(SAMPLE_JPEG),
          });
        }),
    };

    const recovered = await runWithAssetClock(
      preservedPhotoResponse(photoPath, flakyBucket).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      ),
    );

    expect(Result.isSuccess(recovered)).toBe(true);

    if (Result.isSuccess(recovered)) expect(recovered.success.status).toBe(200);
    expect(getAttempts).toBe(3);

    let missingAttempts = 0;

    const missingBucket: DonorPhotoReader = {
      get: () =>
        Effect.sync(() => {
          missingAttempts += 1;

          return null;
        }),
    };

    const missing = await runWithAssetClock(
      preservedPhotoResponse(photoPath, missingBucket).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      ),
    );

    expect(Result.isSuccess(missing)).toBe(true);

    if (Result.isSuccess(missing)) expect(missing.success.status).toBe(404);
    expect(missingAttempts).toBe(1);
  });

  test("internal donor photo and reference R2 reads retry transient errors and never retry missing keys", async () => {
    const refHash = createHash("sha256").update("https://yard.example/a.jpg").digest("hex");
    let photoAttempts = 0;
    let refAttempts = 0;

    const flakyWriter: DonorPhotoWriter = {
      put: () => Effect.void,
      get: (key) =>
        Effect.suspend(() => {
          if (key.startsWith("donor-photos/")) {
            photoAttempts += 1;

            if (photoAttempts === 1) return Effect.fail(new Error("transient photo read error"));

            return Effect.succeed({
              size: SAMPLE_JPEG.byteLength,
              httpMetadata: { contentType: "image/jpeg" },
              bytes: () => Effect.succeed(SAMPLE_JPEG),
              text: () => Effect.succeed(""),
            });
          }

          refAttempts += 1;

          if (refAttempts === 1) return Effect.fail(new Error("transient ref read error"));

          return Effect.succeed({
            size: SAMPLE_HASH.length,
            httpMetadata: { contentType: "text/plain" },
            bytes: () => Effect.succeed(new TextEncoder().encode(SAMPLE_HASH)),
            text: () => Effect.succeed(SAMPLE_HASH),
          });
        }),
    };

    const photoOutcome = await runWithAssetClock(
      readDonorPhoto(`/internal/donor-photos/${SAMPLE_HASH}`, flakyWriter),
    );

    expect(Result.isSuccess(photoOutcome)).toBe(true);

    if (Result.isSuccess(photoOutcome)) expect(photoOutcome.success.status).toBe(200);
    expect(photoAttempts).toBe(2);

    const refOutcome = await runWithAssetClock(
      readDonorPhotoReference(`/internal/donor-photo-references/${refHash}`, flakyWriter),
    );

    expect(Result.isSuccess(refOutcome)).toBe(true);

    if (Result.isSuccess(refOutcome)) expect(refOutcome.success.status).toBe(200);
    expect(refAttempts).toBe(2);
  });

  test("snapshotReader retries transient R2 errors and never retries missing objects", async () => {
    let attempts = 0;
    const payload = new Uint8Array([1, 2, 3]);

    const reader = snapshotReader({
      get: () =>
        Effect.suspend(() => {
          attempts += 1;

          if (attempts === 1) return Effect.fail(r2Error("R2 transient get failure"));

          return Effect.succeed(
            makeR2Body("v1/index.json.gz", payload, () =>
              attempts === 2 ? Effect.fail(r2Error("R2 body reset")) : Effect.succeed(payload),
            ),
          );
        }),
    });

    const recovered = await runWithAssetClock(reader.read("v1/index.json.gz"));

    expect(Result.isSuccess(recovered)).toBe(true);

    if (Result.isSuccess(recovered)) expect(recovered.success).toEqual(payload);
    expect(attempts).toBe(3);

    let missingAttempts = 0;

    const missingReader = snapshotReader({
      get: () =>
        Effect.sync(() => {
          missingAttempts += 1;

          return null;
        }),
    });

    const missing = await runWithAssetClock(missingReader.read("v1/missing.json.gz"));

    expect(Result.isSuccess(missing)).toBe(true);

    if (Result.isSuccess(missing)) expect(missing.success).toBeNull();
    expect(missingAttempts).toBe(1);
  });
});

describe("static guard: no raw unretried site asset fetches", () => {
  test("every non-test cloud source file routes ASSETS/SITE_ASSETS fetches through infrastructure/site-asset.ts", () => {
    const srcRoot = path.resolve(import.meta.dir, "..");
    const files = globSync("**/*.ts", { cwd: srcRoot }).sort();
    const violations: string[] = [];

    for (const rel of files) {
      const normalized = rel.split(path.sep).join("/");

      if (
        normalized === "infrastructure/site-asset.ts" ||
        normalized.endsWith(".test.ts") ||
        normalized.endsWith(".tear.ts")
      ) {
        continue;
      }

      const source = readFileSync(path.join(srcRoot, rel), "utf8");

      if (/\b(?:SITE_ASSETS|ASSETS|assets)\s*\??\.\s*fetch\s*\(/u.test(source)) {
        violations.push(normalized);
      }
    }

    expect(violations).toEqual([]);
  });

  test("R2-backed asset readers route reads through retrySiteAssetRead", () => {
    const srcRoot = path.resolve(import.meta.dir, "..");

    for (const rel of [
      "infrastructure/read-dashboard-asset.ts",
      "photos/photo-response.ts",
      "photos/donor-photo-write.ts",
      "yard-snapshots/stored-object.ts",
    ]) {
      const source = readFileSync(path.join(srcRoot, rel), "utf8");
      expect(source).toContain("retrySiteAssetRead");
    }
  });
});
