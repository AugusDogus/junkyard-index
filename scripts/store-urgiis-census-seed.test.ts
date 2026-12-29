import { expect, test } from "bun:test";
import { IngestionSnapshotStore } from "../src/server/ingestion/ingestion-snapshot-store";
import {
  crawlFixtures,
  fixtureTenant,
  isModelRead,
} from "../src/server/ingestion/urgiis-tenant-test-fixtures";
import { handleChunkRequest } from "./ingestion-container/server";
import {
  prepareCensusSeed,
  storeCensusSeed,
  type PreparedCensusSeed,
} from "./store-urgiis-census-seed";

const start = Date.UTC(2026, 10, 16);
const tenant = fixtureTenant("gamma");

async function capture() {
  const store = IngestionSnapshotStore.memory();
  const { cursor } = await crawlFixtures({
    tenants: [tenant],
    store,
    now: start,
  });
  const { checkpointState } = await store.load(cursor.statePath ?? "");
  return { cursor, census: checkpointState };
}

/** Reads the stored object as the container does for a URG chunk. */
async function containerRead({
  entry: [, { path }],
  bytes,
}: PreparedCensusSeed) {
  let loaded: unknown;
  await handleChunkRequest(
    {
      source: "urgiis",
      day: "2026-11-16",
      runId: "seed-test",
      sourceContext: {
        data: {
          kind: "urgiis",
          censusSeeds: {
            [path]: `snapshot-gzip-v1:${Buffer.from(bytes).toString("base64")}`,
          },
        },
      },
    },
    async (_cursor, _r, _d, _u, _p, _t, options) => {
      loaded = await options?.loadUrgiisCensusSeed?.(path);
      throw new Error("read only");
    },
  ).catch((error: unknown) => {
    if (!(error instanceof Error) || error.message !== "read only") throw error;
  });
  return loaded;
}

test("the crawler reads a prepared seed and starts the yard from it", async () => {
  const seed = prepareCensusSeed(await capture(), tenant, start);
  const [code, { path }] = seed.entry;
  const checkpointState = await containerRead(seed);
  const store = IngestionSnapshotStore.memory();
  const result = await crawlFixtures({
    tenants: [tenant],
    store: {
      ...store,
      load: async (key) =>
        key === path
          ? { vehicles: [], observedVins: [], checkpointState }
          : store.load(key),
    },
    now: start + 3_600_000,
    seeds: new Map([seed.entry]),
  });
  expect(result.warnings.join(" ")).toContain(
    `${code} starts from its captured census`,
  );
  expect(result.reads.filter(isModelRead)).toEqual([]);
  expect(result.vehicles).toHaveLength(4);
});

test("a capture the crawler would refuse is not prepared", async () => {
  const saved = await capture();
  for (const [input, other, now] of [
    [{ ...saved, census: { version: 1, tenants: [] } }, tenant, start],
    [saved, { ...tenant, requestTimeoutMs: 90_000 }, start],
    [saved, tenant, start - 86_400_000],
  ] as const)
    expect(() => prepareCensusSeed(input, other, now)).toThrow();
});

test("storing verifies the object, repeats safely and never replaces another", async () => {
  const seed = prepareCensusSeed(await capture(), tenant, start);
  const { path } = seed.entry[1];
  const objects = new Map<string, Uint8Array>();
  let puts = 0;
  const bucket = {
    get: async (key: string) => objects.get(key) ?? null,
    put: async (key: string, bytes: Uint8Array) => {
      puts++;
      objects.set(key, bytes);
    },
  };
  await storeCensusSeed(seed, bucket);
  await storeCensusSeed(seed, bucket);
  expect(puts).toBe(1);
  expect(objects.get(path)).toEqual(seed.bytes);
  objects.set(path, new Uint8Array([1]));
  await expect(storeCensusSeed(seed, bucket)).rejects.toThrow(
    "different bytes",
  );
  expect(puts).toBe(1);
  await expect(
    storeCensusSeed(seed, { get: async () => null, put: async () => {} }),
  ).rejects.toThrow("did not read back");
});
