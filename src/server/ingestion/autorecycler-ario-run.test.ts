import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { Database } from "./context";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { z } from "zod";
import {
  ARIO_HOURLY_REQUEST_BUDGET,
  ArioRateLimit,
} from "./autorecycler-ario-client";
import { ArioPageSchema } from "./autorecycler-ario-inventory";
import {
  loadArioState,
  readArioRun,
  type ArioRunState,
} from "./autorecycler-ario-run";
import { ARIO_CUSTOMER_YARDS } from "./autorecycler-ario-yards";
import {
  capturedGroupClient,
  freshness,
  initial,
} from "./autorecycler-ario-run-test-support";
import {
  AutorecyclerCursorSchema,
  type AutorecyclerCursor,
} from "./autorecycler-cursor";
import { streamAutorecyclerInventory } from "./autorecycler-connector";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import { ingestDurableSource } from "./durable-ingestion-orchestrator";

/** Publishes one yard from a checkpointed capture. */
async function publishYard(
  cursor: Extract<AutorecyclerCursor, { phase: "ario" }>,
  checkpointState: unknown,
) {
  const database = createClient({ url: ":memory:" });
  let accepted = 0;
  try {
    const chunk = await Effect.runPromise(
      streamAutorecyclerInventory({
        startCursor: cursor,
        loadArioState: async () => checkpointState,
        onBatch: (vehicles) =>
          Effect.sync(() => {
            accepted += vehicles.length;
          }),
      }).pipe(Effect.provideService(Database, drizzle(database))),
    );
    // Replays that share this publication put their own path back, so the
    // connector must have kept the one it was given.
    if (chunk.cursor.phase === "ario")
      expect(chunk.cursor.statePath).toBe(cursor.statePath);
    return { chunk, accepted };
  } finally {
    database.close();
  }
}
// A resumed run checkpoints the same capture as an uninterrupted one. Yards
// published from the same cursor and the same capture are published once per
// file; any difference in either publishes again.
const publications = new Map<string, ReturnType<typeof publishYard>>();

async function replay(failAt?: number) {
  const saved = await capturedGroupClient(failAt);
  const store = IngestionSnapshotStore.memory();
  const load = async (path: string) => (await store.load(path)).checkpointState;
  // Every yard publishes from one checkpoint, which is decoded once.
  let capture: { path: string; state: unknown; digest: string } | undefined;
  let bootstraps = 0;
  const makeClient = (state: ArioRunState) => {
    if (!state.session.key) {
      bootstraps++;
      state.session.key = "offline-public-key";
    }
    return saved.client;
  };
  const waits: number[] = [];
  const failures: string[] = [];
  let accepted = 0;
  let chunks = 0;
  let closing = false;
  const result = await ingestDurableSource({
    runId: "ario-replay",
    initialCursor: initial,
    operations: {
      sleepUntil: async (time) => {
        waits.push(time);
      },
      markFailed: async (_runId, _source, message) => {
        failures.push(message);
        throw new Error(message);
      },
      runChunk: async (_runId, cursor) => {
        if ("snapshotCursor" in cursor)
          throw new Error("Unexpected compact cursor in direct replay");
        chunks++;
        if (cursor.phase === "ario-read") {
          const chunk = await Effect.runPromise(
            readArioRun(cursor, load, makeClient),
          );
          const path = await store.put({
            runId: "ario-replay",
            source: "autorecycler",
            chunk: {
              vehicles: [],
              observedVins: [],
              checkpointState: chunk.checkpointState,
            },
          });
          return {
            ...chunk,
            cursor: AutorecyclerCursorSchema.parse({
              ...chunk.cursor,
              statePath: path,
            }),
          };
        }
        if (cursor.phase === "ario") {
          closing = true;
          const path = cursor.statePath;
          if (!path) throw new Error("Missing Ario checkpoint path");
          if (capture?.path !== path) {
            const state = await load(path);
            const digest = createHash("sha256")
              .update(JSON.stringify(state))
              .digest("hex");
            capture = { path, state, digest };
          }
          const key = JSON.stringify([
            capture.digest,
            { ...cursor, statePath: null },
          ]);
          let publication = publications.get(key);
          if (!publication) {
            publication = publishYard(cursor, capture.state);
            publications.set(key, publication);
          }
          const published = structuredClone(await publication);
          accepted += published.accepted;
          const { chunk } = published;
          return chunk.cursor.phase === "ario"
            ? { ...chunk, cursor: { ...chunk.cursor, statePath: path } }
            : chunk;
        }
        return {
          cursor: { source: "autorecycler", phase: "complete", freshness },
          status: "complete",
          count: accepted,
          errors: [],
          pagesProcessed: 0,
        };
      },
    },
  });
  expect(result.status).toBe("complete");
  expect(failures).toEqual([]);
  expect(closing).toBe(true);
  expect(accepted).toBe(32_453);
  expect(bootstraps).toBe(1);
  expect(saved.directoryCalls()).toBe(1);
  return { ...saved, waits, chunks };
}

test("daily grouped census retains complete stable windows below the hourly budget", async () => {
  const result = await replay();
  expect(result.calls).toHaveLength(34); // 33 windows, including stale Santa Maria, and one closing check.
  expect(result.calls.length + 3).toBeLessThan(ARIO_HOURLY_REQUEST_BUDGET); // HTML, bundle, directory.
  expect(result.waits).toEqual([]);
  expect(result.chunks).toBe(69); // 34 capture, 34 publish, one legacy terminal stand-in.
  expect(result.calls.at(-1)?.slugs).toHaveLength(ARIO_CUSTOMER_YARDS.length);
  expect(
    result.calls
      .filter((call) => call.slugs.includes("cfc-recycling"))
      .map((call) => call.offset),
  ).toEqual([0, 100, 200, 300, 400, 0]);
}, 60_000);

test("429 mid-run checkpoints, sleeps durably and resumes only the unfinished window", async () => {
  const result = await replay(200);
  expect(result.waits).toHaveLength(1);
  expect(result.waits[0]).toBeGreaterThan(Date.now());
  expect(result.calls.map((call) => call.offset).slice(0, 5)).toEqual([
    0, 100, 200, 200, 300,
  ]);
  expect(result.calls.filter((call) => call.offset === 100)).toHaveLength(1);
  expect(result.calls).toHaveLength(35);
}, 60_000);

test("persistent 429 pauses fail the source after 24 checkpoints and preserve published inventory", async () => {
  let checkpointState: unknown;
  let calls = 0;
  let waits = 0;
  let failure = "";
  const result = await ingestDurableSource({
    runId: "ario-rate-limited",
    initialCursor: initial,
    operations: {
      sleepUntil: async () => {
        waits++;
      },
      runChunk: async (_runId, cursor) => {
        if ("snapshotCursor" in cursor)
          throw new Error("Unexpected compact cursor in direct replay");
        if (cursor.phase !== "ario-read") throw new Error("Unexpected cursor");
        const chunk = await Effect.runPromise(
          readArioRun(
            cursor,
            async () => checkpointState,
            () => ({
              yards: async () => {
                calls++;
                if (calls > 24)
                  throw new Error(
                    "Exceeded the expected rate-limit retry bound",
                  );
                throw new ArioRateLimit(Date.now() + 3_600_000);
              },
              pages: async () => {
                throw new Error("Directory did not complete");
              },
            }),
          ),
        );
        checkpointState = chunk.checkpointState;
        return {
          ...chunk,
          cursor: AutorecyclerCursorSchema.parse({
            ...chunk.cursor,
            statePath: "offline-state",
          }),
        };
      },
      markFailed: async (_runId, _source, message) => {
        failure = message;
        return {
          cursor: initial,
          status: "failed",
          count: 0,
          errors: [message],
          pagesProcessed: 0,
        };
      },
    },
  });
  expect(result.status).toBe("failed");
  expect(calls).toBe(24);
  expect(waits).toBe(23);
  expect(failure).toContain("24 consecutive rate-limit pauses");
  expect(failure).toContain("Published inventory is preserved");
});

test("a completed rank window resets the persisted consecutive rate-limit count", async () => {
  const saved = await capturedGroupClient();
  const recovered = await Effect.runPromise(
    readArioRun(
      { ...initial, statePath: "offline-state" },
      async () => ({ session: {}, pages: {}, consecutiveRateLimits: 23 }),
      () => saved.client,
    ),
  );
  const state = await loadArioState(
    "offline-state",
    async () => recovered.checkpointState,
  );
  expect(state.consecutiveRateLimits).toBe(0);
  if (recovered.cursor.phase !== "ario-read")
    throw new Error("Expected the next rank window");
  const paused = await Effect.runPromise(
    readArioRun(
      { ...recovered.cursor, statePath: "offline-state" },
      async () => recovered.checkpointState,
      () => ({
        ...saved.client,
        pages: async () => {
          throw new ArioRateLimit(Date.now() + 3_600_000);
        },
      }),
    ),
  );
  const resumed = await loadArioState(
    "offline-state",
    async () => paused.checkpointState,
  );
  expect(resumed.consecutiveRateLimits).toBe(1);
});

test("saved native opening responses fit the combined 34-customer bounds with CFC and Colorado intact", async () => {
  const directory: unknown = await Bun.file(
    new URL("./fixtures/ario/yards.json", import.meta.url),
  ).json();
  const groupSchema = ArioPageSchema.extend({
    items: ArioPageSchema.shape.items.max(ARIO_CUSTOMER_YARDS.length * 100),
    yards_meta: ArioPageSchema.shape.yards_meta.max(ARIO_CUSTOMER_YARDS.length),
  });
  const opening = groupSchema.parse(
    JSON.parse(
      gunzipSync(
        await Bun.file(
          new URL("./fixtures/ario/expanded-opening.json.gz", import.meta.url),
        ).bytes(),
      ).toString(),
    ),
  );
  const cfc = groupSchema.parse(
    JSON.parse(
      gunzipSync(
        await Bun.file(
          new URL("./fixtures/ario/cfc-group-21.json.gz", import.meta.url),
        ).bytes(),
      ).toString(),
    ),
  );
  const colorado = z
    .record(ArioPageSchema)
    .parse(
      JSON.parse(
        gunzipSync(
          await Bun.file(
            new URL(
              "./fixtures/ario/colorado-auto-and-parts-englewood-co.json.gz",
              import.meta.url,
            ),
          ).bytes(),
        ).toString(),
      ),
    )["0"];
  if (!colorado) throw new Error("Missing Colorado opening capture");
  const raw = {
    ...opening,
    items: [
      ...opening.items,
      ...cfc.items.filter((item) => item.yard === "cfc-recycling"),
      ...colorado.items,
    ],
    yards_meta: [
      ...opening.yards_meta,
      ...cfc.yards_meta.filter((meta) => meta.yard === "cfc-recycling"),
      ...colorado.yards_meta,
    ],
  };
  const result = await Effect.runPromise(
    readArioRun(initial, undefined, () => ({
      yards: async () => directory,
      pages: async (slugs, offset) => {
        expect(slugs).toEqual(ARIO_CUSTOMER_YARDS.map((yard) => yard.slug));
        expect(offset).toBe(0);
        return raw;
      },
    })),
  );
  const state = await loadArioState(
    "saved-live-group",
    async () => result.checkpointState,
  );
  expect(Object.keys(state.pages)).toHaveLength(34);
  expect(
    Object.values(state.pages).reduce(
      (sum, windows) => sum + (windows["0"]?.items.length ?? 0),
      0,
    ),
  ).toBe(3395);
  expect(state.pages["cfc-recycling"]?.["0"]?.total).toBe(422);
  expect(state.pages["cfc-recycling"]?.["0"]?.items).toHaveLength(100);
});
