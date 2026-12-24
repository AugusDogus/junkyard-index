// Checks a census captured outside production for one configured URG yard, and
// with --store writes it to private Blob storage. It publishes nothing: add
// the printed entry to `URGIIS_CENSUS_SEEDS`, and the yard's next run uses it.
// usage: bun scripts/store-urgiis-census-seed.ts <state.json> <tenant code> [--store]
import { z } from "zod";
import { IngestionSnapshotStore } from "../src/server/ingestion/ingestion-snapshot-store";
import {
  UrgiisCensus,
  URGIIS_DAY_MS,
} from "../src/server/ingestion/urgiis-census";
import { URGIIS_TENANTS } from "../src/server/ingestion/urgiis-configuration";
import { UrgiisCursor } from "../src/server/ingestion/urgiis-cursor";

const [file, code, store] = z
  .union([
    z.tuple([z.string(), z.string()]),
    z.tuple([z.string(), z.string(), z.literal("--store")]),
  ])
  .parse(process.argv.slice(2));
const tenant = URGIIS_TENANTS.find((t) => t.code === code);
if (!tenant)
  throw new Error(`Add ${code} to URGIIS_TENANTS before checking its census.`);
const saved = z
  .object({ cursor: z.unknown(), census: z.unknown() })
  .parse(await Bun.file(file).json());
// The strict parse proves the qualification, checksum, floor and completion.
const cursor = UrgiisCursor.parse(saved.cursor, [tenant]);
const done = cursor.completed[0];
if (cursor.phase !== "complete" || !cursor.stateHash || !cursor.startedAt)
  throw new Error(`The capture of ${code} has not finished.`);
if (!done || !("accepted" in done))
  throw new Error(`The capture of ${code} was blocked: ${done?.blocked}`);
const now = Date.now();
const { census } = UrgiisCensus.seed(
  saved.census,
  cursor.stateHash,
  [tenant],
  now,
);
if (!census.tenants.length)
  throw new Error(`The census does not match ${code}'s current qualification.`);
console.error(
  `${code}: ${done.accepted} cars, ${cursor.requests} requests, read from ${new Date(cursor.startedAt).toISOString()} (${((now - cursor.startedAt) / URGIIS_DAY_MS).toFixed(1)} days old; evidence carries for less than six days, four in a recovery run).`,
);
if (store) {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) throw new Error("Set BLOB_READ_WRITE_TOKEN to store the census.");
  const path = await IngestionSnapshotStore.vercelBlob(
    token,
  ).putCheckpointState({
    runId: `census-seed-${code}`,
    source: "urgiis",
    state: census,
  });
  console.log(JSON.stringify([code, { path, stateHash: cursor.stateHash }]));
}
