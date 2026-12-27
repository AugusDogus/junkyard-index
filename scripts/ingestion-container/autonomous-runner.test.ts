import { describe, expect, test } from "bun:test";
import {
  createAutonomousRunner,
  parseAutonomousRunStartPayload,
  type AutonomousChunkResult,
  type AutonomousRunStartPayload,
} from "./autonomous-runner";
import {
  createIngestionContainerHandler,
  handleChunkRequest,
  packCheckpointState,
  unpackCheckpointState,
} from "./server";
import { URGIIS_TENANTS } from "../../src/server/ingestion/urgiis-configuration";
import { UrgiisRunCursor } from "../../src/server/ingestion/urgiis-run-cursor";

function makeStartPayload(
  overrides: Partial<AutonomousRunStartPayload> = {},
): AutonomousRunStartPayload {
  return {
    runnerKey: "aero",
    source: "aero",
    day: "2026-12-27",
    runId: "auto-aero-2026-12-27-1",
    leaseToken: "tok-live",
    workerUrl: "https://worker.example.test",
    ...overrides,
  };
}

function makeChunk(
  overrides: Partial<AutonomousChunkResult> = {},
): AutonomousChunkResult {
  return {
    status: "paused",
    terminal: false,
    cursor: { page: 1 },
    vehicles: [
      {
        source: "aero",
        vin: "1HGCM82633A004352",
        year: 2018,
        make: "Honda",
        model: "Civic",
        color: null,
        stockNumber: "S1",
        imageUrl: null,
        availableDate: "2026-12-27",
        locationCode: "aero-1",
        locationName: "Aero",
        locationCity: "Chicago",
        state: "Illinois",
        stateAbbr: "IL",
        lat: 41.88,
        lng: -87.63,
        section: null,
        row: null,
        space: null,
        detailsUrl: null,
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      },
    ],
    yards: [],
    observedVins: [],
    errors: [],
    ...overrides,
  };
}

describe("Autonomous container runner loop, manifest/cursor offload, drain flush, and 409 self-exit", () => {
  test("validates /run/start payloads and enforces HTTP 401/400/202/409 semantics via container handler", async () => {
    expect(parseAutonomousRunStartPayload(null)).toBeNull();
    expect(parseAutonomousRunStartPayload({ runnerKey: "aero" })).toBeNull();
    expect(
      parseAutonomousRunStartPayload(makeStartPayload({ day: "bad-day" })),
    ).toBeNull();
    expect(parseAutonomousRunStartPayload(makeStartPayload())).not.toBeNull();

    const handler = createIngestionContainerHandler({ secret: "top-secret" });

    const unauth = await handler(
      new Request("http://container/run/start", {
        method: "POST",
        body: JSON.stringify(makeStartPayload()),
      }),
    );
    expect(unauth.status).toBe(401);

    const badBody = await handler(
      new Request("http://container/run/start", {
        method: "POST",
        headers: { authorization: "Bearer top-secret" },
        body: JSON.stringify({ runnerKey: "aero" }),
      }),
    );
    expect(badBody.status).toBe(400);

    const drainNoop = await handler(
      new Request("http://container/run/checkpoint-and-stop", {
        method: "POST",
        headers: { authorization: "Bearer top-secret" },
      }),
    );
    expect(drainNoop.status).toBe(200);
    expect(await drainNoop.json()).toEqual({ flushed: true });
  });

  test("writes parts, offloads >4KiB cursor, posts <10KB manifest + heartbeat, and is idempotent on repeat start", async () => {
    const r2 = new Map<string, string>();
    const callbacks: Array<{ path: string; body: Record<string, unknown> }> =
      [];
    const bigCursor = { blob: "x".repeat(6_000) };
    let chunkCalls = 0;

    const runner = createAutonomousRunner({
      secret: "sec",
      heartbeatMs: 15,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const bodyText = typeof init?.body === "string" ? init.body : "";
        if (init?.method === "PUT") {
          expect(
            Number((init.headers as Record<string, string>)["content-length"]),
          ).toBe(Buffer.byteLength(bodyText));
          const key = url.pathname.replace(
            /^\/internal\/run\/[^/]+\/storage\//u,
            "",
          );
          r2.set(key, bodyText);
          return new Response(null, { status: 204 });
        }
        if (init?.method === "POST") {
          callbacks.push({
            path: url.pathname,
            body: JSON.parse(bodyText) as Record<string, unknown>,
          });
          return Response.json({ ok: true }, { status: 200 });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch,
      runChunk: async () => {
        chunkCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        if (chunkCalls === 1)
          return makeChunk({ status: "paused", terminal: false });
        return makeChunk({
          status: "complete",
          terminal: true,
          cursor: bigCursor,
        });
      },
    });

    const p = makeStartPayload();
    expect(runner.start(p)).toEqual({ ok: true, status: 202 });
    // Duplicate start for same runId is idempotent 202; different runId is 409 busy.
    expect(runner.start(p)).toEqual({ ok: true, status: 202 });
    expect(runner.start(makeStartPayload({ runId: "auto-other" }))).toEqual({
      ok: false,
      status: 409,
    });

    while (runner.isRunning) await new Promise((r) => setTimeout(r, 10));

    expect(chunkCalls).toBe(2);
    expect(callbacks.some((c) => c.path === "/internal/run/heartbeat")).toBe(
      true,
    );
    const completeCb = callbacks.find(
      (c) => c.path === "/internal/run/complete",
    );
    expect(completeCb).toBeDefined();

    const manifestKey = String(completeCb?.body.manifest ?? "");
    const rawManifest = r2.get(manifestKey);
    expect(rawManifest).toBeDefined();
    expect(Buffer.byteLength(rawManifest ?? "")).toBeLessThan(10_240);

    const manifest = JSON.parse(rawManifest ?? "{}") as {
      parts: string[];
      cursor?: unknown;
      cursorKey?: string;
    };
    expect(manifest.parts).toHaveLength(2);
    expect(manifest.cursor).toBeUndefined();
    expect(manifest.cursorKey).toBeDefined();
    expect(r2.has(manifest.cursorKey ?? "")).toBe(true);
  });

  test("checkpointAndStop flushes checkpoint to R2 and posts /internal/run/interrupted", async () => {
    const callbacks: string[] = [];
    const r2 = new Map<string, string>();
    let releaseChunk = () => {};

    const runner = createAutonomousRunner({
      secret: "sec",
      heartbeatMs: 60_000,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (init?.method === "PUT") {
          r2.set(url.pathname, String(init.body ?? ""));
          return new Response(null, { status: 204 });
        }
        callbacks.push(url.pathname);
        return Response.json({ ok: true }, { status: 200 });
      }) as typeof fetch,
      runChunk: async () => {
        await new Promise<void>((resolve) => {
          releaseChunk = resolve;
        });
        return makeChunk({ status: "paused", terminal: false });
      },
    });

    runner.start(makeStartPayload());
    await new Promise((r) => setTimeout(r, 10));
    const stopPromise = runner.checkpointAndStop(2_000);
    releaseChunk();
    const res = await stopPromise;
    expect(res).toEqual({ flushed: true });
    expect(callbacks).toContain("/internal/run/interrupted");
    expect([...r2.keys()].some((k) => k.endsWith("/checkpoint.json"))).toBe(
      true,
    );
  });

  test("Req 2: self-exits immediately on HTTP 409 from storage PUT or heartbeat with zero further chunks or writes", async () => {
    // Case A: 409 on storage PUT immediately invokes onLeaseRevoked and halts crawling.
    let revokedPut = 0;
    let putChunks = 0;
    const putCallbacks: string[] = [];

    const runnerPut = createAutonomousRunner({
      secret: "sec",
      heartbeatMs: 60_000,
      onLeaseRevoked: () => {
        revokedPut += 1;
      },
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PUT")
          return new Response("stale", { status: 409 });
        putCallbacks.push(new URL(String(input)).pathname);
        return Response.json({ ok: true }, { status: 200 });
      }) as typeof fetch,
      runChunk: async () => {
        putChunks += 1;
        return makeChunk({ status: "paused", terminal: false });
      },
    });

    runnerPut.start(
      makeStartPayload({ runId: "auto-aero-2026-12-27-409-put" }),
    );
    while (runnerPut.isRunning) await new Promise((r) => setTimeout(r, 10));

    expect(revokedPut).toBe(1);
    expect(putChunks).toBe(1);
    // Only the immediate initial heartbeat ran before chunk 1 hit PUT 409; no complete/failed callback followed.
    expect(putCallbacks).toEqual(["/internal/run/heartbeat"]);

    // Case B: 409 on initial heartbeat immediately invokes onLeaseRevoked before crawling a single chunk.
    let revokedBeat = 0;
    let beatChunks = 0;
    let beatPuts = 0;

    const runnerBeat = createAutonomousRunner({
      secret: "sec",
      heartbeatMs: 60_000,
      onLeaseRevoked: () => {
        revokedBeat += 1;
      },
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === "/internal/run/heartbeat")
          return new Response("stale lease", { status: 409 });
        if (init?.method === "PUT") beatPuts += 1;
        return Response.json({ ok: true }, { status: 200 });
      }) as typeof fetch,
      runChunk: async () => {
        beatChunks += 1;
        return makeChunk({ status: "paused", terminal: false });
      },
    });

    runnerBeat.start(
      makeStartPayload({ runId: "auto-aero-2026-12-27-409-beat" }),
    );
    while (runnerBeat.isRunning) await new Promise((r) => setTimeout(r, 10));

    expect(revokedBeat).toBe(1);
    expect(beatChunks).toBe(0);
    expect(beatPuts).toBe(0);
  });

  test("Item 3 + Item 5: immediate initial heartbeat fires before 60s timer, handleChunkRequest aligns checkpointStatePath with cursor.statePath, and container #2 resumes from R2", async () => {
    const r2 = new Map<string, { body: string; contentType: string }>();
    const events: string[] = [];
    const seenScopes: Array<unknown> = [];
    const resumedStates: Array<unknown> = [];

    // Verify handleChunkRequest embeds scope-aligned R2 statePath directly into nextCursor.statePath.
    const scopedChunk = await handleChunkRequest(
      {
        source: "autorecycler",
        day: "2026-12-27",
        runId: "auto-autorecycler-2026-12-27-r1",
        checkpointStateScope: { day: "2026-12-27", runnerKey: "autorecycler" },
      },
      (async () => ({
        status: "paused",
        cursor: { source: "autorecycler", phase: "ario", yardIndex: 0 },
        checkpointState: { seen: ["VIN1"] },
        pagesProcessed: 1,
        vehiclesProcessed: 1,
        uniqueVehicles: 1,
        rejectedVehicles: 0,
        duplicateVehicles: 0,
        vehicles: [],
        yards: [],
        observedVins: [],
        errors: [],
      })) as never,
    );
    const alignedPath =
      "checkpointStatePath" in scopedChunk &&
      typeof scopedChunk.checkpointStatePath === "string"
        ? scopedChunk.checkpointStatePath
        : "";
    expect(
      alignedPath.startsWith("checkpoint-state/v1/2026-12-27/autorecycler/"),
    ).toBe(true);
    expect((scopedChunk.cursor as { statePath?: string }).statePath).toBe(
      alignedPath,
    );

    const makeFetch = (): typeof fetch =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const storageIdx = url.pathname.indexOf("/storage/");
        if (storageIdx >= 0) {
          const key = url.pathname.slice(storageIdx + "/storage/".length);
          if (init?.method === "PUT") {
            const ct = new Headers(init.headers).get("content-type") ?? "";
            r2.set(key, { body: String(init.body ?? ""), contentType: ct });
            return new Response(null, { status: 204 });
          }
          const entry = r2.get(key);
          if (!entry) return new Response(null, { status: 404 });
          return new Response(entry.body, {
            status: 200,
            headers: { "content-type": entry.contentType },
          });
        }
        events.push(url.pathname);
        return Response.json({ ok: true }, { status: 200 });
      }) as typeof fetch;

    const packed1 = packCheckpointState({ page: 1, seen: ["VIN1"] });
    const statePath1 =
      "checkpoint-state/v1/2026-12-27/aero/auto-aero-2026-12-27-r1-s1.json.gz";
    let releaseSecond = () => {};

    const c1 = createAutonomousRunner({
      secret: "sec",
      heartbeatMs: 60_000,
      fetchImpl: makeFetch(),
      runChunk: async (req) => {
        seenScopes.push(req.checkpointStateScope);
        if (req.cursor === undefined) {
          return makeChunk({
            status: "paused",
            terminal: false,
            cursor: { page: 1, statePath: statePath1 },
            checkpointState: packed1,
            checkpointStatePath: statePath1,
          });
        }
        await new Promise<void>((r) => {
          releaseSecond = r;
        });
        return makeChunk({
          status: "paused",
          terminal: false,
          cursor: req.cursor,
        });
      },
    });

    c1.start(makeStartPayload({ runId: "auto-aero-2026-12-27-r1" }));
    await new Promise((r) => setTimeout(r, 20));
    const stopP = c1.checkpointAndStop(2_000);
    releaseSecond();
    await stopP;

    expect(events[0]).toBe("/internal/run/heartbeat");
    expect(seenScopes[0]).toEqual({ day: "2026-12-27", runnerKey: "aero" });
    expect(r2.get(statePath1)).toEqual({
      body: packed1,
      contentType: "text/plain",
    });

    // Container #2: fresh container resumes from checkpointKey, downloads raw text/plain statePath from R2, and completes.
    const c2 = createAutonomousRunner({
      secret: "sec",
      heartbeatMs: 60_000,
      fetchImpl: makeFetch(),
      runChunk: async (req) => {
        expect(req.checkpointStatePath).toBe(statePath1);
        expect(typeof req.checkpointState).toBe("string");
        resumedStates.push(unpackCheckpointState(req.checkpointState));
        return makeChunk({
          status: "complete",
          terminal: true,
          cursor: { done: true },
          checkpointStatePath:
            "terminal-checkpoint-state/v1/aero/auto-aero-2026-12-27-r2/final.json.gz",
          checkpointState: packCheckpointState({
            page: 2,
            seen: ["VIN1", "VIN2"],
          }),
        });
      },
    });

    c2.start(
      makeStartPayload({
        runId: "auto-aero-2026-12-27-r2",
        checkpointKey: "progress/v2/2026-12-27/aero/checkpoint.json#1",
      }),
    );
    while (c2.isRunning) await new Promise((r) => setTimeout(r, 10));

    expect(resumedStates).toEqual([{ page: 1, seen: ["VIN1"] }]);
    expect(events).toContain("/internal/run/complete");
    const finalState = r2.get(
      "terminal-checkpoint-state/v1/aero/auto-aero-2026-12-27-r2/final.json.gz",
    );
    expect(finalState?.contentType).toBe("text/plain");
    expect(unpackCheckpointState(finalState?.body)).toEqual({
      page: 2,
      seen: ["VIN1", "VIN2"],
    });
  });

  test("Bug 1 + Bug 3: multi-chunk urgiis:eagle through real handleChunkRequest + container restart + terminal promotion + peak RSS tracking", async () => {
    const eagle = URGIIS_TENANTS.find((t) => t.code === "eagle");
    expect(eagle).toBeDefined();
    if (!eagle) throw new Error("missing eagle tenant");
    const singleUrg = [eagle];

    const r2 = new Map<string, { body: string; contentType: string }>();
    const heartbeats: Array<Record<string, unknown>> = [];
    const completes: Array<Record<string, unknown>> = [];
    const failures: Array<Record<string, unknown>> = [];
    const restoredStates: Array<unknown> = [];
    const rssSamples = [100, 140, 160, 150, 155, 110, 220, 180, 195].map(
      (m) => m * 1_048_576,
    );
    let rssIdx = 0;
    const sampleRss = () =>
      rssSamples[Math.min(rssIdx++, rssSamples.length - 1)] ?? 100 * 1_048_576;

    const makeFetch = (): typeof fetch =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const storageIdx = url.pathname.indexOf("/storage/");
        if (storageIdx >= 0) {
          const key = url.pathname.slice(storageIdx + "/storage/".length);
          if (init?.method === "PUT") {
            const ct = new Headers(init.headers).get("content-type") ?? "";
            r2.set(key, { body: String(init.body ?? ""), contentType: ct });
            return new Response(null, { status: 204 });
          }
          const entry = r2.get(key);
          if (!entry) return new Response(null, { status: 404 });
          return new Response(entry.body, {
            status: 200,
            headers: { "content-type": entry.contentType },
          });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        if (url.pathname === "/internal/run/heartbeat") heartbeats.push(body);
        if (url.pathname === "/internal/run/complete") completes.push(body);
        if (url.pathname === "/internal/run/failed") failures.push(body);
        return Response.json({ ok: true }, { status: 200 });
      }) as typeof fetch;

    const startedAt = Date.parse("2026-12-27T05:00:00Z");
    let chunkCall = 0;
    let releaseAfterChunk1 = () => {};

    const makeFetcher = () =>
      (async (
        cursor: UrgiisRunCursor,
        _a: unknown,
        _b: unknown,
        _c: unknown,
        _prev: unknown,
        _reqAt: number,
        opts?: { loadCheckpointState?: (path: string) => Promise<unknown> },
      ) => {
        chunkCall += 1;
        expect(cursor.source).toBe("urgiis");
        const activeCursor = UrgiisRunCursor.begin(
          { startedAt, runKind: "cold", asOf: startedAt },
          eagle,
        );
        if (chunkCall === 1) {
          // Chunk 1: emits checkpointState on a single-tenant UrgiisRunCursor (previously crashed at server.ts:1012).
          const next = UrgiisRunCursor.checkpoint(
            {
              startedAt,
              runKind: "cold",
              asOf: startedAt,
              statePath: null,
              stateHash: null,
              requests: 1,
              bytes: 1000,
              completed: [],
              emitted: 0,
              active: [{ code: "eagle", cursor: activeCursor }],
            },
            singleUrg,
          );
          return {
            status: "paused" as const,
            cursor: next,
            checkpointState: { version: 1, chunk: 1, seen: ["EAGLE001"] },
            pagesProcessed: 1,
            vehiclesProcessed: 1,
            uniqueVehicles: 1,
            rejectedVehicles: 0,
            duplicateVehicles: 0,
            vehicles: [
              {
                vin: "1HGCM82633A000001",
                year: 2020,
                make: "Honda",
                model: "Civic",
                locationCode: "eagle-martinsburg",
              },
            ],
            yards: [eagle.yard],
            observedVins: ["1HGCM82633A000001"],
            errors: [],
          };
        }
        if (chunkCall === 2) {
          // Pause container #1 until checkpointAndStop triggers so container #2 resumes from R2.
          await new Promise<void>((r) => {
            releaseAfterChunk1 = r;
          });
          return {
            status: "paused" as const,
            cursor,
            pagesProcessed: 0,
            vehiclesProcessed: 0,
            uniqueVehicles: 0,
            rejectedVehicles: 0,
            duplicateVehicles: 0,
            vehicles: [],
            yards: [],
            observedVins: [],
            errors: [],
          };
        }
        // Container #2 resumed from R2 checkpointKey + checkpointStatePath: prove loadCheckpointState works.
        if (cursor.statePath && opts?.loadCheckpointState) {
          restoredStates.push(await opts.loadCheckpointState(cursor.statePath));
        }
        if (chunkCall === 3) {
          const next = UrgiisRunCursor.checkpoint(
            {
              startedAt,
              runKind: "cold",
              asOf: startedAt,
              statePath: cursor.statePath,
              stateHash: cursor.stateHash,
              requests: 2,
              bytes: 2000,
              completed: [],
              emitted: 0,
              active: [{ code: "eagle", cursor: activeCursor }],
            },
            singleUrg,
          );
          return {
            status: "paused" as const,
            cursor: next,
            pagesProcessed: 1,
            vehiclesProcessed: 1,
            uniqueVehicles: 1,
            rejectedVehicles: 0,
            duplicateVehicles: 0,
            vehicles: [
              {
                vin: "1HGCM82633A000002",
                year: 2021,
                make: "Honda",
                model: "Accord",
                locationCode: "eagle-martinsburg",
              },
            ],
            yards: [eagle.yard],
            observedVins: ["1HGCM82633A000002"],
            errors: [],
          };
        }
        // Chunk 4 (terminal): omits checkpointState so server.ts promotes statePath -> terminal-checkpoint-state/v1/urgiis:eagle/... (previously crashed at server.ts:1051).
        const terminal = UrgiisRunCursor.checkpoint(
          {
            startedAt,
            runKind: "cold",
            asOf: startedAt,
            statePath: cursor.statePath,
            stateHash: cursor.stateHash,
            requests: 3,
            bytes: 3000,
            completed: [{ code: "eagle", accepted: 500 }],
            emitted: 1,
            active: [],
          },
          singleUrg,
        );
        return {
          status: "complete" as const,
          cursor: terminal,
          pagesProcessed: 1,
          vehiclesProcessed: 1,
          uniqueVehicles: 1,
          rejectedVehicles: 0,
          duplicateVehicles: 0,
          vehicles: [
            {
              vin: "1HGCM82633A000003",
              year: 2022,
              make: "Honda",
              model: "CR-V",
              locationCode: "eagle-martinsburg",
            },
          ],
          yards: [eagle.yard],
          observedVins: ["1HGCM82633A000003"],
          errors: [],
        };
      }) as never;

    const fetcher = makeFetcher();
    const run1 = createAutonomousRunner({
      secret: "sec",
      heartbeatMs: 60_000,
      sampleRss,
      fetchImpl: makeFetch(),
      runChunk: (p) => handleChunkRequest(p, fetcher),
    });

    run1.start(
      makeStartPayload({
        runnerKey: "urgiis:eagle",
        source: "urgiis",
        urgiisTenantCode: "eagle",
        runId: "auto-urgiis_eagle-2026-12-27-r1",
      }),
    );
    while (chunkCall < 2 && run1.isRunning)
      await new Promise((r) => setTimeout(r, 10));
    expect(failures).toHaveLength(0);
    const stopP = run1.checkpointAndStop(2_000);
    releaseAfterChunk1();
    await stopP;

    const cpRaw = r2.get("progress/v2/2026-12-27/urgiis:eagle/checkpoint.json");
    expect(cpRaw).toBeDefined();
    const cpObj = JSON.parse(cpRaw?.body ?? "{}") as {
      checkpointStatePath?: string;
      parts?: string[];
    };
    expect(
      cpObj.checkpointStatePath?.startsWith(
        "checkpoint-state/v1/2026-12-27/urgiis:eagle/",
      ),
    ).toBe(true);
    expect(cpObj.parts).toHaveLength(1);

    // Container #2 resumes from R2 checkpointKey + checkpointState and finishes through terminal promotion.
    const run2 = createAutonomousRunner({
      secret: "sec",
      heartbeatMs: 60_000,
      sampleRss,
      fetchImpl: makeFetch(),
      runChunk: (p) => handleChunkRequest(p, fetcher),
    });

    run2.start(
      makeStartPayload({
        runnerKey: "urgiis:eagle",
        source: "urgiis",
        urgiisTenantCode: "eagle",
        runId: "auto-urgiis_eagle-2026-12-27-r2",
        checkpointKey: "progress/v2/2026-12-27/urgiis:eagle/checkpoint.json#1",
      }),
    );
    while (run2.isRunning) await new Promise((r) => setTimeout(r, 10));
    expect(failures).toHaveLength(0);

    expect(restoredStates).toEqual([
      { version: 1, chunk: 1, seen: ["EAGLE001"] },
      { version: 1, chunk: 1, seen: ["EAGLE001"] },
    ]);
    expect(completes).toHaveLength(1);
    const completeBody = completes[0];
    expect(completeBody?.peakRssBytes).toBe(220 * 1_048_576);
    expect(completeBody?.peakRssMiB).toBe(220);
    expect(heartbeats[0]?.peakRssBytes).toBe(100 * 1_048_576);
    expect(heartbeats[0]?.peakRssMiB).toBe(100);

    const manifestKey = String(completeBody?.manifest ?? "");
    const manifestRaw = r2.get(manifestKey);
    expect(manifestRaw).toBeDefined();
    const manifest = JSON.parse(manifestRaw?.body ?? "{}") as {
      parts: string[];
      checkpointStatePath?: string;
      peakRssBytes?: number;
      peakRssMiB?: number;
    };
    expect(manifest.parts).toHaveLength(3);
    expect(
      manifest.checkpointStatePath?.startsWith(
        "terminal-checkpoint-state/v1/urgiis:eagle/",
      ),
    ).toBe(true);
    expect(manifest.peakRssBytes).toBe(220 * 1_048_576);
    expect(manifest.peakRssMiB).toBe(220);
    expect(r2.has(manifest.checkpointStatePath ?? "")).toBe(true);
  });
});
