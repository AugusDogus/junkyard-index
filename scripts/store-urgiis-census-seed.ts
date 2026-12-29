// Checks a census captured outside production for one configured URG yard and
// prints its URGIIS_CENSUS_SEEDS entry. It writes nothing unless --store names
// the crawler's HandoffSnapshots bucket.
// usage: bun scripts/store-urgiis-census-seed.ts <state.json> <tenant code> [--store <bucket>]
// <state.json> holds the capture's terminal `cursor` and its `census`.
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import {
  UrgiisCensus,
  URGIIS_DAY_MS,
} from "../src/server/ingestion/urgiis-census";
import {
  URGIIS_CENSUS_SEED_PREFIX,
  type UrgiisCensusSeed,
} from "../src/server/ingestion/urgiis-census-seeds";
import { URGIIS_TENANTS } from "../src/server/ingestion/urgiis-configuration";
import { UrgiisCursor } from "../src/server/ingestion/urgiis-cursor";
import type { UrgiisTenant } from "../src/server/ingestion/urgiis-tenant";

const captureSchema = z.object({ cursor: z.unknown(), census: z.unknown() });

export interface PreparedCensusSeed {
  readonly entry: readonly [code: string, seed: UrgiisCensusSeed];
  /** The R2 object: the gzipped census value alone. */
  readonly bytes: Uint8Array;
  readonly accepted: number;
  readonly startedAt: number;
}

/** Throws unless the crawler would accept this capture for `tenant` at `now`. */
export function prepareCensusSeed(
  input: unknown,
  tenant: UrgiisTenant,
  now: number,
): PreparedCensusSeed {
  const { code } = tenant;
  const saved = captureSchema.parse(input);
  // The strict parse proves the qualification, checksum, floor and completion.
  const cursor = UrgiisCursor.parse(saved.cursor, [tenant]);
  const done = cursor.completed[0];
  if (cursor.phase !== "complete" || !cursor.stateHash || !cursor.startedAt)
    throw new Error(
      `The capture of ${code} has not finished. Finish it before storing it.`,
    );
  if (!done || !("accepted" in done))
    throw new Error(
      `The capture of ${code} was blocked: ${done?.blocked ?? "no result"}. Capture it again.`,
    );
  const bytes = new Uint8Array(gzipSync(JSON.stringify(saved.census)));
  // Check what the crawler will read back, not the value it came from.
  const { census } = UrgiisCensus.seed(
    JSON.parse(gunzipSync(bytes).toString("utf8")),
    cursor.stateHash,
    [tenant],
    now,
  );
  if (!census.tenants.length)
    throw new Error(
      `The census does not match ${code}'s entry in URGIIS_TENANTS. Copy the captured tenant's fields exactly, or capture it again.`,
    );
  const path = `${URGIIS_CENSUS_SEED_PREFIX}${code}/state.json-${cursor.stateHash}.gz`;
  return {
    entry: [code, { path, stateHash: cursor.stateHash }],
    bytes,
    accepted: done.accepted,
    startedAt: cursor.startedAt,
  };
}

export interface SeedBucket {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, bytes: Uint8Array): Promise<void>;
}

/** Stores the seed once and verifies it. Never replaces a different object. */
export async function storeCensusSeed(
  seed: PreparedCensusSeed,
  bucket: SeedBucket,
) {
  const { path } = seed.entry[1];
  const same = (bytes: Uint8Array | null) =>
    bytes !== null && Buffer.from(bytes).equals(seed.bytes);
  const existing = await bucket.get(path);
  if (same(existing)) return;
  if (existing)
    throw new Error(
      `${path} already holds different bytes. Nothing was written; inspect that object first.`,
    );
  await bucket.put(path, seed.bytes);
  if (!same(await bucket.get(path)))
    throw new Error(
      `${path} did not read back as written. Do not add its entry; delete the object and store it again.`,
    );
}

function cloudflareBucket(name: string): SeedBucket {
  const { account, token } = z
    .object({ account: z.string().min(1), token: z.string().min(1) })
    .parse({
      account: process.env.CLOUDFLARE_ACCOUNT_ID,
      token: process.env.CLOUDFLARE_API_TOKEN,
    });
  const send = async (key: string, init: RequestInit) => {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${encodeURIComponent(name)}/objects/${encodeURIComponent(key)}`,
      { ...init, headers: { authorization: `Bearer ${token}` } },
    );
    if (!response.ok && !(init.method === "GET" && response.status === 404))
      throw new Error(
        `R2 ${init.method} of ${key} in ${name} returned HTTP ${response.status}. Check the bucket name and the token's R2 access.`,
      );
    return response;
  };
  return {
    async get(key) {
      const response = await send(key, { method: "GET" });
      return response.status === 404
        ? null
        : new Uint8Array(await response.arrayBuffer());
    },
    async put(key, bytes) {
      await send(key, { method: "PUT", body: new Uint8Array(bytes) });
    },
  };
}

if (import.meta.main) {
  const [file, code, , bucket] = z
    .union([
      z.tuple([z.string(), z.string()]),
      z.tuple([z.string(), z.string(), z.literal("--store"), z.string()]),
    ])
    .parse(process.argv.slice(2));
  const tenant = URGIIS_TENANTS.find((t) => t.code === code);
  if (!tenant)
    throw new Error(
      `Add ${code} to URGIIS_TENANTS before checking its census.`,
    );
  const now = Date.now();
  const seed = prepareCensusSeed(await Bun.file(file).json(), tenant, now);
  const age = ((now - seed.startedAt) / URGIIS_DAY_MS).toFixed(1);
  console.error(
    `${code}: ${seed.accepted} cars, read from ${new Date(seed.startedAt).toISOString()} (${age} days old). A run carries evidence for less than six days, or four in a recovery run.`,
  );
  if (bucket) {
    await storeCensusSeed(seed, cloudflareBucket(bucket));
    console.error(`Stored and verified in ${bucket}. Add this entry:`);
  } else console.error("Dry run: nothing was written. The entry would be:");
  console.log(JSON.stringify(seed.entry));
}
