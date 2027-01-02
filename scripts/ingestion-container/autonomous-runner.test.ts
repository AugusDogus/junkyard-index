import { describe, expect, test } from "bun:test";
import {
  createAutonomousRunner,
  MeteredChunkFailure,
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

  test("preserves restart:true empty chunks, accumulates Kernel usage across refused chunks and resumes, retries transient 5xx R2 PUT and cooldown callbacks, enforces request timeouts and chunk-progress heartbeats, fails closed on unreadable checkpoints, and discards failed-chunk state", async () => {
    // 1. restart:true with 0 vehicles is written to R2 and preserved in manifest so superseded cars are cleared.
    {
      const r2 = new Map<string, string>();
      const completes: Array<Record<string, unknown>> = [];
      let seq = 0;

      const fetchImpl = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(
          typeof input === "string" ? input : input.toString(),
        );
        const method = init?.method ?? "GET";
        if (url.pathname.includes("/storage/")) {
          const key = url.pathname.split("/storage/")[1] ?? "";
          if (method === "PUT") {
            r2.set(key, String(init?.body ?? ""));
            return new Response(null, { status: 204 });
          }
          const hit = r2.get(key);
          return hit !== undefined
            ? new Response(hit, { status: 200 })
            : new Response(null, { status: 404 });
        }
        if (url.pathname === "/internal/run/complete") {
          completes.push(
            JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          );
        }
        return Response.json({ ok: true }, { status: 200 });
      }) as typeof fetch;

      const runner = createAutonomousRunner({
        secret: "sec",
        heartbeatMs: 60_000,
        fetchImpl,
        runChunk: async () => {
          seq += 1;
          if (seq === 1) {
            return {
              status: "paused",
              terminal: false,
              cursor: { step: 1 },
              vehicles: [{ vin: "OLDVIN1" }],
              yards: [{ code: "joliet-1" }],
              observedVins: [],
              errors: [],
            };
          }
          if (seq === 2) {
            return {
              status: "paused",
              terminal: false,
              restart: true,
              cursor: { step: 2 },
              vehicles: [],
              yards: [],
              observedVins: [],
              errors: [],
            };
          }
          return {
            status: "complete",
            terminal: true,
            cursor: { step: 3 },
            vehicles: [{ vin: "NEWVIN1" }],
            yards: [{ code: "joliet-1" }],
            observedVins: [],
            errors: [],
          };
        },
      });

      runner.start(
        makeStartPayload({
          runnerKey: "joliet",
          source: "joliet",
          runId: "auto-joliet-restart",
        }),
      );
      while (runner.isRunning) await new Promise((r) => setTimeout(r, 10));

      expect(completes).toHaveLength(1);
      const manifest = JSON.parse(
        r2.get(String(completes[0]?.manifest)) ?? "{}",
      ) as {
        parts: string[];
      };
      expect(manifest.parts).toHaveLength(3);
      const restartPart = JSON.parse(
        r2.get(manifest.parts[1] ?? "") ?? "{}",
      ) as {
        restart?: boolean;
        vehicles: unknown[];
      };
      expect(restartPart.restart).toBe(true);
      expect(restartPart.vehicles).toEqual([]);
    }

    // 2. Refused chunk records kernelUsageEvents in part + checkpoint, retries 503 on R2 PUT and cooldown callback, and carries cumulative usage to resumed container.
    {
      const r2 = new Map<string, string>();
      const cooldowns: Array<Record<string, unknown>> = [];
      const seenContexts: unknown[] = [];
      let putFailsLeft = 1;
      let cooldownFailsLeft = 2;

      const fetchImpl = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(
          typeof input === "string" ? input : input.toString(),
        );
        const method = init?.method ?? "GET";
        if (url.pathname.includes("/storage/")) {
          const key = url.pathname.split("/storage/")[1] ?? "";
          if (method === "PUT") {
            if (key.includes("/parts/") && putFailsLeft > 0) {
              putFailsLeft -= 1;
              return new Response("transient", { status: 503 });
            }
            r2.set(key, String(init?.body ?? ""));
            return new Response(null, { status: 204 });
          }
          const hit = r2.get(key);
          return hit !== undefined
            ? new Response(hit, { status: 200 })
            : new Response(null, { status: 404 });
        }
        if (url.pathname === "/internal/run/cooldown") {
          if (cooldownFailsLeft > 0) {
            cooldownFailsLeft -= 1;
            return new Response("worker unavailable", { status: 503 });
          }
          cooldowns.push(
            JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          );
        }
        return Response.json({ ok: true }, { status: 200 });
      }) as typeof fetch;

      const ev1 = {
        id: "k1",
        source: "upullrparts",
        mode: "headless",
        startedAt: 1,
        endedAt: 2,
      };
      const ev2 = {
        id: "k2",
        source: "upullrparts",
        mode: "headless",
        startedAt: 3,
        endedAt: 4,
      };

      const run1 = createAutonomousRunner({
        secret: "sec",
        heartbeatMs: 60_000,
        retryDelaysMs: [1, 1, 1],
        sleep: async () => {},
        fetchImpl,
        runChunk: async (req) => {
          seenContexts.push(req.sourceContext);
          return {
            status: "paused",
            terminal: false,
            cursor: { page: 1 },
            vehicles: [],
            yards: [],
            observedVins: [],
            kernelUsageEvents: [ev1],
            retryAfterMs: 3_600_000,
            deferral: { kind: "refusal" },
            errors: ["429"],
          };
        },
      });

      run1.start(
        makeStartPayload({
          runnerKey: "upullrparts",
          source: "upullrparts",
          runId: "auto-upullrparts-k1",
          sourceContext: { kernelUsage: [] },
        }),
      );
      while (run1.isRunning) await new Promise((r) => setTimeout(r, 10));

      expect(putFailsLeft).toBe(0);
      expect(cooldownFailsLeft).toBe(0);
      expect(cooldowns).toHaveLength(1);
      expect(cooldowns[0]?.retryMs).toBe(3_600_000);
      const savedCp = JSON.parse(
        r2.get("progress/v2/2026-12-27/upullrparts/checkpoint.json") ?? "{}",
      ) as { parts: string[]; kernelUsageEvents?: unknown[] };
      expect(savedCp.parts).toHaveLength(1);
      expect(savedCp.kernelUsageEvents).toEqual([ev1]);

      // Container #2 resumes from checkpoint and runs 2 chunks: sees ev1 on chunk 1, then ev1+ev2 on chunk 2!
      let r2Seq = 0;
      const run2 = createAutonomousRunner({
        secret: "sec",
        heartbeatMs: 60_000,
        retryDelaysMs: [1, 1],
        sleep: async () => {},
        fetchImpl,
        runChunk: async (req) => {
          seenContexts.push(req.sourceContext);
          r2Seq += 1;
          if (r2Seq === 1) {
            return {
              status: "paused",
              terminal: false,
              cursor: { page: 2 },
              vehicles: [{ vin: "V1" }],
              yards: [{ code: "upull" }],
              observedVins: [],
              kernelUsageEvents: [ev2],
              errors: [],
            };
          }
          return {
            status: "complete",
            terminal: true,
            cursor: { page: 3 },
            vehicles: [{ vin: "V2" }],
            yards: [{ code: "upull" }],
            observedVins: [],
            errors: [],
          };
        },
      });

      run2.start(
        makeStartPayload({
          runnerKey: "upullrparts",
          source: "upullrparts",
          runId: "auto-upullrparts-k2",
          checkpointKey: String(cooldowns[0]?.cp),
          sourceContext: { kernelUsage: [] },
        }),
      );
      while (run2.isRunning) await new Promise((r) => setTimeout(r, 10));

      expect(seenContexts).toEqual([
        { kernelUsage: [] },
        { kernelUsage: [ev1] },
        { kernelUsage: [ev1, ev2] },
      ]);
    }

    // 3. Persistent 503 on cooldown callback is NOT silently ignored (falls through to failed callback).
    {
      const failedCallbacks: Array<Record<string, unknown>> = [];
      let cooldownAttempts = 0;
      const fetchImpl = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(
          typeof input === "string" ? input : input.toString(),
        );
        if (url.pathname === "/internal/run/cooldown") {
          cooldownAttempts += 1;
          return new Response("down", { status: 503 });
        }
        if (url.pathname === "/internal/run/failed") {
          failedCallbacks.push(
            JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          );
        }
        return Response.json({ ok: true }, { status: 200 });
      }) as typeof fetch;

      const runner = createAutonomousRunner({
        secret: "sec",
        heartbeatMs: 60_000,
        retryDelaysMs: [1, 1],
        sleep: async () => {},
        fetchImpl,
        runChunk: async () => ({
          status: "paused",
          terminal: false,
          cursor: { step: 1 },
          vehicles: [],
          yards: [],
          observedVins: [],
          retryAfterMs: 3_600_000,
          deferral: { kind: "refusal" },
          errors: [],
        }),
      });

      runner.start(makeStartPayload({ runId: "auto-aero-cd-503" }));
      while (runner.isRunning) await new Promise((r) => setTimeout(r, 10));
      expect(cooldownAttempts).toBe(3);
      expect(failedCallbacks).toHaveLength(1);
      expect(String(failedCallbacks[0]?.error)).toContain(
        "Autonomous coordinator callback",
      );
      expect(String(failedCallbacks[0]?.error)).toContain("503");
    }

    // 4. Failed checkpoint read fails closed (never starts from zero, never overwrites checkpoint.json)
    //    AND failed chunk discards corrupt cursor/vehicles without overwriting good checkpoint.
    {
      const r2 = new Map<string, string>();
      const goodCheckpoint = JSON.stringify({
        cursor: { step: 5 },
        parts: ["progress/v2/2026-12-27/aero/parts/good-p0.json"],
      });
      const ckKey = "progress/v2/2026-12-27/aero/checkpoint.json";
      r2.set(ckKey, goodCheckpoint);
      let chunksCalled = 0;
      const failedCallbacks: Array<Record<string, unknown>> = [];

      const failingReadFetch = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(
          typeof input === "string" ? input : input.toString(),
        );
        if (
          url.pathname.includes("/storage/") &&
          (init?.method ?? "GET") === "GET"
        ) {
          return new Response("r2 error", { status: 503 });
        }
        if (url.pathname === "/internal/run/failed") {
          failedCallbacks.push(
            JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          );
        }
        return Response.json({ ok: true }, { status: 200 });
      }) as typeof fetch;

      const failClosedRunner = createAutonomousRunner({
        secret: "sec",
        heartbeatMs: 60_000,
        retryDelaysMs: [1],
        sleep: async () => {},
        fetchImpl: failingReadFetch,
        runChunk: async () => {
          chunksCalled += 1;
          return {
            status: "complete",
            terminal: true,
            cursor: null,
            vehicles: [],
            yards: [],
            observedVins: [],
            errors: [],
          };
        },
      });

      failClosedRunner.start(
        makeStartPayload({
          runId: "auto-aero-cp-read-err",
          checkpointKey: `${ckKey}#1`,
        }),
      );
      while (failClosedRunner.isRunning)
        await new Promise((r) => setTimeout(r, 10));
      expect(chunksCalled).toBe(0);
      expect(r2.get(ckKey)).toBe(goodCheckpoint);
      expect(failedCallbacks).toHaveLength(1);
      expect(failedCallbacks[0]?.cp).toBe(`${ckKey}#1`);
      expect(String(failedCallbacks[0]?.error)).toContain(
        "Autonomous R2 storage proxy",
      );

      // Now test failed chunk: Chunk 1 succeeds, Chunk 2 returns status="failed" with corrupt cursor & cars.
      let seq = 0;
      const failChunkCallbacks: Array<Record<string, unknown>> = [];
      const r2b = new Map<string, string>();
      const normalFetch = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(
          typeof input === "string" ? input : input.toString(),
        );
        if (url.pathname.includes("/storage/")) {
          const key = url.pathname.split("/storage/")[1] ?? "";
          if (init?.method === "PUT") {
            r2b.set(key, String(init.body ?? ""));
            return new Response(null, { status: 204 });
          }
          const hit = r2b.get(key);
          return hit !== undefined
            ? new Response(hit, { status: 200 })
            : new Response(null, { status: 404 });
        }
        if (url.pathname === "/internal/run/failed") {
          failChunkCallbacks.push(
            JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          );
        }
        return Response.json({ ok: true }, { status: 200 });
      }) as typeof fetch;

      const discardRunner = createAutonomousRunner({
        secret: "sec",
        heartbeatMs: 60_000,
        fetchImpl: normalFetch,
        runChunk: async () => {
          seq += 1;
          if (seq === 1) {
            return {
              status: "paused",
              terminal: false,
              cursor: { step: "good-1" },
              vehicles: [{ vin: "GOOD1" }],
              yards: [{ code: "aero-main" }],
              observedVins: [],
              errors: [],
            };
          }
          return {
            status: "failed",
            terminal: false,
            cursor: { step: "CORRUPT-2" },
            vehicles: [{ vin: "BAD_PARTIAL" }],
            yards: [{ code: "aero-main" }],
            observedVins: [],
            errors: ["upstream parse failed"],
          };
        },
      });

      discardRunner.start(
        makeStartPayload({ runId: "auto-aero-discard-fail" }),
      );
      while (discardRunner.isRunning)
        await new Promise((r) => setTimeout(r, 10));

      const savedAfterFail = JSON.parse(r2b.get(ckKey) ?? "{}") as {
        cursor: { step: string };
        parts: string[];
      };
      expect(savedAfterFail.cursor).toEqual({ step: "good-1" });
      expect(savedAfterFail.parts).toHaveLength(1);
      expect(failChunkCallbacks).toHaveLength(1);
      expect(failChunkCallbacks[0]?.cp).toBe(`${ckKey}#1`);
    }

    // 5. Explicit per-request timeout aborts hung HTTP calls AND heartbeats stop during a hung chunk.
    {
      let abortedSeen = false;
      const timeoutFetch = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(
          typeof input === "string" ? input : input.toString(),
        );
        if (url.pathname.includes("/storage/")) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              abortedSeen = true;
              reject(new DOMException("aborted", "AbortError"));
            });
          });
        }
        return Response.json({ ok: true }, { status: 200 });
      }) as typeof fetch;

      const timeoutRunner = createAutonomousRunner({
        secret: "sec",
        heartbeatMs: 60_000,
        requestTimeoutMs: 15,
        retryDelaysMs: [],
        fetchImpl: timeoutFetch,
        runChunk: async () => ({
          status: "paused",
          terminal: false,
          cursor: { step: 1 },
          vehicles: [{ vin: "V1" }],
          yards: [{ code: "aero-main" }],
          observedVins: [],
          errors: [],
        }),
      });
      timeoutRunner.start(
        makeStartPayload({ runId: "auto-aero-http-timeout" }),
      );
      while (timeoutRunner.isRunning)
        await new Promise((r) => setTimeout(r, 10));
      expect(abortedSeen).toBe(true);

      // Hung chunk stops heartbeating once maxChunkSilenceMs is exceeded.
      let nowVal = 1_000;
      let hbCount = 0;
      let releaseHungChunk!: () => void;
      const hungRunner = createAutonomousRunner({
        secret: "sec",
        heartbeatMs: 15,
        maxChunkSilenceMs: 100,
        now: () => nowVal,
        fetchImpl: (async (input: string | URL | Request) => {
          const url = new URL(
            typeof input === "string" ? input : input.toString(),
          );
          if (url.pathname === "/internal/run/heartbeat") hbCount += 1;
          return Response.json({ ok: true }, { status: 200 });
        }) as typeof fetch,
        runChunk: async () => {
          await new Promise<void>((r) => {
            releaseHungChunk = r;
          });
          return {
            status: "complete",
            terminal: true,
            cursor: null,
            vehicles: [],
            yards: [],
            observedVins: [],
            errors: [],
          };
        },
      });
      hungRunner.start(makeStartPayload({ runId: "auto-aero-hung-chunk" }));
      await new Promise((r) => setTimeout(r, 40));
      const beforeSilence = hbCount;
      expect(beforeSilence).toBeGreaterThanOrEqual(2);
      nowVal += 500; // exceed maxChunkSilenceMs (100ms)
      await new Promise((r) => setTimeout(r, 50));
      const afterSilence = hbCount;
      await new Promise((r) => setTimeout(r, 50));
      expect(hbCount).toBe(afterSilence);
      releaseHungChunk();
      while (hungRunner.isRunning) await new Promise((r) => setTimeout(r, 10));
    }

    // 6. R2-B P2 #1: Failed chunks still save kernelUsageEvents so monthly spend caps never undercount.
    {
      const r2k = new Map<string, string>();
      const failedCbs: Array<{ cp?: string | null; error?: string }> = [];
      const seenContexts: unknown[] = [];
      const ckKey = "progress/v2/2026-12-27/aero/checkpoint.json";
      const failEvent = {
        id: "k-fail-1",
        source: "aero",
        mode: "headless",
        startedAt: 1_000,
        endedAt: 2_500,
      };
      const fetchK = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(
          typeof input === "string" ? input : input.toString(),
        );
        const body = typeof init?.body === "string" ? init.body : "";
        if (url.pathname.includes("/storage/")) {
          const key = url.pathname.split("/storage/")[1] ?? "";
          if (init?.method === "PUT") {
            r2k.set(key, body);
            return new Response(null, { status: 204 });
          }
          const hit = r2k.get(key);
          return hit !== undefined
            ? new Response(hit, { status: 200 })
            : new Response(null, { status: 404 });
        }
        if (url.pathname === "/internal/run/failed") {
          failedCbs.push(JSON.parse(body));
        }
        return Response.json({ ok: true }, { status: 200 });
      }) as typeof fetch;

      const runner1 = createAutonomousRunner({
        secret: "sec",
        heartbeatMs: 60_000,
        fetchImpl: fetchK,
        runChunk: async () => ({
          status: "failed",
          terminal: false,
          cursor: { step: "bad" },
          vehicles: [],
          yards: [],
          observedVins: [],
          errors: ["kernel session crashed"],
          kernelUsageEvents: [failEvent],
        }),
      });
      runner1.start(makeStartPayload({ runId: "auto-aero-kernel-fail-1" }));
      while (runner1.isRunning) await new Promise((r) => setTimeout(r, 10));

      expect(failedCbs).toHaveLength(1);
      expect(failedCbs[0]?.cp).toBe(`${ckKey}#1`);
      const savedCp = JSON.parse(r2k.get(ckKey) ?? "{}") as {
        parts: string[];
        kernelUsageEvents?: unknown[];
      };
      expect(savedCp.kernelUsageEvents).toEqual([failEvent]);
      expect(savedCp.parts).toHaveLength(1);
      const savedPart = JSON.parse(r2k.get(savedCp.parts[0] ?? "") ?? "{}") as {
        kernelUsageEvents?: unknown[];
      };
      expect(savedPart.kernelUsageEvents).toEqual([failEvent]);

      // Resume from checkpoint -> next chunk receives accumulated kernelUsageEvents in sourceContext!
      const runner2 = createAutonomousRunner({
        secret: "sec",
        heartbeatMs: 60_000,
        fetchImpl: fetchK,
        runChunk: async (payload) => {
          seenContexts.push(payload.sourceContext);
          return {
            status: "complete",
            terminal: true,
            cursor: { done: true },
            vehicles: [],
            yards: [],
            observedVins: [],
            errors: [],
          };
        },
      });
      runner2.start(
        makeStartPayload({
          runId: "auto-aero-kernel-fail-2",
          checkpointKey: failedCbs[0]?.cp ?? null,
        }),
      );
      while (runner2.isRunning) await new Promise((r) => setTimeout(r, 10));
      expect(seenContexts).toEqual([{ kernelUsage: [failEvent] }]);
    }

    // 7. R2-B P2 #3: c.restart clears stale cpPath so old checkpoint state path never leaks into manifest.
    {
      const r2r = new Map<string, string>();
      let completedManifestKey: string | null = null;
      const runnerRestart = createAutonomousRunner({
        secret: "sec",
        heartbeatMs: 60_000,
        fetchImpl: (async (
          input: string | URL | Request,
          init?: RequestInit,
        ) => {
          const url = new URL(
            typeof input === "string" ? input : input.toString(),
          );
          const body = typeof init?.body === "string" ? init.body : "";
          if (url.pathname.includes("/storage/")) {
            const key = url.pathname.split("/storage/")[1] ?? "";
            if (init?.method === "PUT") {
              r2r.set(key, body);
              return new Response(null, { status: 204 });
            }
            return new Response(null, { status: 404 });
          }
          if (url.pathname === "/internal/run/complete") {
            completedManifestKey =
              (JSON.parse(body) as { manifest?: string }).manifest ?? null;
          }
          return Response.json({ ok: true }, { status: 200 });
        }) as typeof fetch,
        runChunk: async () => ({
          status: "complete",
          terminal: true,
          restart: true,
          cursor: { restarted: true },
          vehicles: [{ vin: "1HGCM82633A009999" }],
          yards: [{ code: "aero-main" }],
          observedVins: [],
          errors: [],
        }),
      });
      runnerRestart.start(
        makeStartPayload({
          runId: "auto-aero-restart-clear-cp",
          previousCheckpointStatePath:
            "terminal-checkpoint-state/v1/aero/old-run/stale.json.gz",
          previousCheckpointState: "stale-bytes",
        }),
      );
      while (runnerRestart.isRunning)
        await new Promise((r) => setTimeout(r, 10));
      expect(completedManifestKey).not.toBeNull();
      const manifest = JSON.parse(
        r2r.get(completedManifestKey ?? "") ?? "{}",
      ) as { checkpointStatePath?: string };
      expect(manifest.checkpointStatePath).toBeUndefined();
    }

    // 8. R3-B P2 #1: failed and cooldown callbacks carry kernelUsageEvents, and resuming when
    //    sourceContext.kernelUsage already has the merged event deduplicates by id without double-counting.
    {
      const r2m = new Map<string, string>();
      const callbackBodies: Array<{
        route: string;
        body: Record<string, unknown>;
      }> = [];
      const seenContexts: unknown[] = [];
      const ev1 = {
        id: "kern-r3-1",
        source: "upullrparts",
        mode: "headless",
        startedAt: 1_766_880_000_000,
        endedAt: 1_766_880_010_000,
      };
      const ev2 = {
        id: "kern-r3-2",
        source: "upullrparts",
        mode: "headless",
        startedAt: 1_766_880_020_000,
        endedAt: 1_766_880_030_000,
      };

      const fetchM = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = new URL(
          typeof input === "string" ? input : input.toString(),
        );
        const body = typeof init?.body === "string" ? init.body : "";
        if (url.pathname.includes("/storage/")) {
          const key = url.pathname.split("/storage/")[1] ?? "";
          if (init?.method === "PUT") {
            r2m.set(key, body);
            return new Response(null, { status: 204 });
          }
          const found = r2m.get(key);
          return found !== undefined
            ? new Response(found, { status: 200 })
            : new Response(null, { status: 404 });
        }
        if (url.pathname.startsWith("/internal/run/")) {
          callbackBodies.push({
            route: url.pathname.slice("/internal/run/".length),
            body: JSON.parse(body) as Record<string, unknown>,
          });
        }
        return Response.json({ ok: true }, { status: 200 });
      }) as typeof fetch;

      const r1 = createAutonomousRunner({
        secret: "sec",
        heartbeatMs: 60_000,
        fetchImpl: fetchM,
        runChunk: async () => ({
          status: "paused",
          terminal: false,
          cursor: { page: 1 },
          vehicles: [],
          yards: [],
          observedVins: [],
          kernelUsageEvents: [ev1],
          retryAfterMs: 60_000,
          deferral: { kind: "refusal" },
          errors: ["429"],
        }),
      });
      r1.start(
        makeStartPayload({
          runnerKey: "upullrparts",
          source: "upullrparts",
          runId: "auto-upullrparts-r3-1",
          sourceContext: { kernelUsage: [] },
        }),
      );
      while (r1.isRunning) await new Promise((r) => setTimeout(r, 10));

      const cooldownCb = callbackBodies.find((c) => c.route === "cooldown");
      expect(cooldownCb?.body.kernelUsageEvents).toEqual([ev1]);

      // Attempt 2 resumes with BOTH sourceContext.kernelUsage=[ev1] (already merged into monthly ledger)
      // AND checkpointKey containing ev1 -> sourceContext must deduplicate ev1 by id, and failed callback
      // must carry [ev1, ev2]!
      const r2Runner = createAutonomousRunner({
        secret: "sec",
        heartbeatMs: 60_000,
        fetchImpl: fetchM,
        runChunk: async (payload) => {
          seenContexts.push(payload.sourceContext);
          return {
            status: "failed",
            terminal: false,
            cursor: { page: 2 },
            vehicles: [],
            yards: [],
            observedVins: [],
            kernelUsageEvents: [ev2],
            errors: ["browser disconnected"],
          };
        },
      });
      r2Runner.start(
        makeStartPayload({
          runnerKey: "upullrparts",
          source: "upullrparts",
          runId: "auto-upullrparts-r3-2",
          checkpointKey:
            typeof cooldownCb?.body.cp === "string" ? cooldownCb.body.cp : null,
          sourceContext: { kernelUsage: [ev1] },
        }),
      );
      while (r2Runner.isRunning) await new Promise((r) => setTimeout(r, 10));

      expect(seenContexts).toEqual([{ kernelUsage: [ev1] }]);
      const failedCb = callbackBodies.find((c) => c.route === "failed");
      expect(failedCb?.body.kernelUsageEvents).toEqual([ev1, ev2]);

      // A chunk that throws still reports the browsers it opened.
      callbackBodies.length = 0;
      const throwing = createAutonomousRunner({
        secret: "sec",
        heartbeatMs: 60_000,
        fetchImpl: fetchM,
        runChunk: async () => {
          throw new MeteredChunkFailure(new Error("getVehicles failed"), [
            { ...ev2, mode: "headful" },
          ]);
        },
      });
      throwing.start(
        makeStartPayload({
          runnerKey: "upullrparts",
          source: "upullrparts",
          runId: "auto-upullrparts-r3-3",
          sourceContext: { kernelUsage: [] },
        }),
      );
      while (throwing.isRunning) await new Promise((r) => setTimeout(r, 10));
      expect(
        callbackBodies.find((c) => c.route === "failed")?.body,
      ).toMatchObject({
        error: "getVehicles failed",
        kernelUsageEvents: [{ ...ev2, mode: "headful" }],
      });
    }
  });
});
