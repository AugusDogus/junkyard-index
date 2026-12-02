import { parseDurableSourceCursor } from "./durable-cursor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { drizzle } from "drizzle-orm/libsql";
import { eq } from "drizzle-orm";
import { ingestionSourceRun } from "~/schema";
import type { PypStoreCursor } from "./durable-cursor";
import { createDurableIngestionRepository } from "./durable-ingestion-repository";
import {
  createTestClient,
  TEST_SCHEMA,
  makeVehicle,
} from "./durable-ingestion-test-fixtures";
import type { FetchedDurableSourceChunk } from "./durable-ingestion-types";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import type { PypNativeCheckpoint } from "./pyp-native-checkpoint";

function savedHead(row: { nextCursor: string | null } | undefined) {
  if (!row?.nextCursor) return null;
  const cursor = parseDurableSourceCursor("pyp", row.nextCursor);
  return cursor.storeCodes === null ? null : (cursor.nativeReceiptHead ?? null);
}

const initial: PypStoreCursor = {
  source: "pyp",
  storeCodes: null,
  storeIndex: 0,
  page: 0,
};
const storeCodes = Array.from({ length: 20 }, (_, i) => String(1200 + i));
const digest = (body: string) =>
  createHash("sha256").update(body).digest("hex");

function chunk(page: number, color?: string): FetchedDurableSourceChunk<"pyp"> {
  const vehicles = color ? [{ ...makeVehicle(), color }] : [];
  return {
    cursor: { source: "pyp", storeCodes, storeIndex: 0, page },
    status: "paused",
    pagesProcessed: 1,
    vehiclesProcessed: vehicles.length,
    uniqueVehicles: vehicles.length,
    duplicateVehicles: 0,
    rejectedVehicles: 0,
    errors: [],
    vehicles,
    yards: [],
  };
}

test("PYP links the winning native checkpoint and empty terminal page through the same cursor update", async () => {
  const { client, cleanup } = createTestClient();
  try {
    await client.executeMultiple(TEST_SCHEMA);
    const database = drizzle(client);
    const snapshots = IngestionSnapshotStore.memory();
    const repo = createDurableIngestionRepository(database, client, snapshots);
    const runId = crypto.randomUUID();
    await repo.initialize(runId, async () => ["pyp"]);
    const read = () =>
      database
        .select()
        .from(ingestionSourceRun)
        .where(eq(ingestionSourceRun.runId, runId))
        .get();
    const startedAt = (await read())?.startedAt.getTime();
    const first = {
      runId,
      requestedCursor: initial,
      fetched: chunk(1, "Blue"),
    };
    const sealing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pieces: PypNativeCheckpoint[] = [];
    const loser = repo.checkpointChunk({
      ...first,
      fetched: chunk(1, "Red"),
      sealPypChunk: async (receipt) => {
        pieces.push(receipt);
        sealing.resolve();
        await release.promise;
        return digest("losing attempt");
      },
    });
    await sealing.promise;
    const won = await repo
      .checkpointChunk({
        ...first,
        sealPypChunk: async (receipt) => {
          pieces.push(receipt);
          return digest("winning attempt");
        },
      })
      .finally(async () => {
        release.resolve();
        await loser;
      });
    const row = await read();
    const [discarded, winner] = pieces;
    const [pathname] = snapshots.pathnames();
    expect(pieces).toHaveLength(2);
    expect(snapshots.pathnames()).toHaveLength(1);
    if (!pathname || startedAt === undefined)
      throw Error("Missing ordinary PYP checkpoint or registered snapshot");
    expect(winner).toEqual({
      runId,
      sourceRunId: runId + ":pyp",
      sourceStartedAt: startedAt,
      priorHead: null,
      priorPages: 0,
      pages: 1,
      status: "paused",
      restart: false,
      snapshot: {
        pathname,
        sha256: digest(
          JSON.stringify({
            vehicles: first.fetched.vehicles,
            observedVins: [],
          }),
        ),
      },
    });
    expect(discarded?.snapshot?.pathname).not.toBe(pathname);
    expect(discarded?.snapshot?.sha256).not.toBe(winner?.snapshot?.sha256);
    expect(savedHead(row)).toBe(digest("winning attempt"));
    expect(row?.snapshotChunks).toBe(JSON.stringify([pathname]));
    await repo.checkpointChunk({
      ...first,
      sealPypChunk: async (receipt) => {
        pieces.push(receipt);
        return null;
      },
    });
    expect(pieces).toHaveLength(2);
    expect(savedHead(await read())).toBe(digest("winning attempt"));

    const completed = await repo.checkpointChunk({
      runId,
      requestedCursor: won.cursor,
      fetched: {
        ...chunk(0),
        cursor: {
          source: "pyp",
          storeCodes,
          storeIndex: storeCodes.length,
          page: 0,
        },
        status: "complete",
      },
      sealPypChunk: async (receipt) => {
        pieces.push(receipt);
        return digest("terminal");
      },
    });
    expect(completed.status).toBe("complete");
    expect(pieces[2]).toMatchObject({
      priorHead: digest("winning attempt"),
      priorPages: 1,
      pages: 1,
      status: "complete",
      snapshot: null,
    });
    expect(savedHead(await read())).toBe(digest("terminal"));
    expect((await read())?.snapshotChunks).toBe(JSON.stringify([pathname]));
    await client.execute({
      sql: "update ingestion_run set active_slot = null, status = 'success' where id = ?",
      args: [runId],
    });
    await repo.cleanupBatch(runId);
    expect(snapshots.pathnames()).toEqual([]);
    expect(savedHead(await read())).toBe(digest("terminal"));
  } finally {
    cleanup();
  }
});

test.each(["missing", "disabled", "restart", "rejected", "invalid"])(
  "PYP clears a %s native link and never resumes a partial chain",
  async (reason) => {
    const { client, cleanup } = createTestClient();
    try {
      await client.executeMultiple(TEST_SCHEMA);
      const database = drizzle(client);
      const repo = createDurableIngestionRepository(
        database,
        client,
        IngestionSnapshotStore.memory(),
      );
      const runId = crypto.randomUUID();
      await repo.initialize(runId, async () => ["pyp"]);
      const first = chunk(1, "Red");
      const opening = await repo.checkpointChunk({
        runId,
        requestedCursor: initial,
        fetched: first,
        sealPypChunk: async () => digest("opening"),
      });
      const second = chunk(2, "Blue");
      let calls = 0;
      const seal = async () => {
        calls++;
        if (reason === "rejected") throw new Error("R2 write failed");
        if (reason === "missing") return null;
        if (reason === "invalid") return "invalid digest";
        return digest("second");
      };
      const continued = await repo.checkpointChunk({
        runId,
        requestedCursor: opening.cursor,
        fetched: reason === "restart" ? { ...second, restart: true } : second,
        ...(reason === "disabled" ? {} : { sealPypChunk: seal }),
      });
      expect(continued.pagesProcessed).toBe(2);
      expect(calls).toBe(reason === "disabled" || reason === "restart" ? 0 : 1);
      const closed = await repo.checkpointChunk({
        runId,
        requestedCursor: continued.cursor,
        fetched: {
          ...chunk(0),
          cursor: {
            source: "pyp",
            storeCodes,
            storeIndex: storeCodes.length,
            page: 0,
          },
          status: "complete",
        },
        sealPypChunk: async () => {
          calls++;
          return digest("revived");
        },
      });
      expect(closed.status).toBe("complete");
      expect(closed.pagesProcessed).toBe(3);
      expect(calls).toBe(reason === "disabled" || reason === "restart" ? 0 : 1);
      const source = await database
        .select()
        .from(ingestionSourceRun)
        .where(eq(ingestionSourceRun.runId, runId))
        .get();
      expect(savedHead(source)).toBeNull();
    } finally {
      cleanup();
    }
  },
);
