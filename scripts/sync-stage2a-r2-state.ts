import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { createClient } from "@libsql/client";
import { Redis } from "@upstash/redis";
import { get as getVercelBlob } from "@vercel/blob";
import { z } from "zod";
import type { AutorecyclerOrgGeo } from "../src/server/ingestion/autorecycler-transform";
import {
  KERNEL_MONTHLY_BUDGET_USD,
  KERNEL_USD_PER_SECOND,
  type MeteredKernelSource,
} from "../src/server/ingestion/kernel-usage";
import type { KernelUsageEntry } from "../src/server/ingestion/kernel-usage-store";
import {
  AutorecyclerOrgGeoSchema,
  KernelUsageEntrySchema,
  WeberbrothersDetailCacheEntrySchema,
} from "../src/server/ingestion/source-crawl-context";
import {
  URGIIS_CENSUS_SEED_PREFIX,
  URGIIS_CENSUS_SEEDS,
} from "../src/server/ingestion/urgiis-census-seeds";
import {
  WEBERBROTHERS_DETAIL_CACHE_PREFIX,
  type WeberbrothersDetailCacheEntry,
} from "../src/server/ingestion/weberbrothers-detail-cache";
import { WeberbrothersRecordSchema } from "../src/server/ingestion/weberbrothers-parser";

export const DEFAULT_PRODUCTION_HANDOFF_BUCKET =
  "junkyard-index-ingestion-handoffsnapsho5vixfa6pbiir5yfyvlthqijq";
export const PERSONAL_CLOUDFLARE_ACCOUNT_ID = "2eb48085dd191ee2016d4a0d28498a68";

const AUTORECYCLER_ORG_GEO_KEY = "autorecycler-org-geo/v1/orgs.json";
const WEBERBROTHERS_DETAIL_CACHE_KEY = "weberbrothers-detail-cache/v1/cache.json.gz";
const METERED_KERNEL_SOURCES = Object.keys(
  KERNEL_MONTHLY_BUDGET_USD,
) as MeteredKernelSource[];

const MAX_BROWSER_MS = 420_000;

const R2AutorecyclerDocSchema = z.object({
  version: z.literal(1),
  updatedAt: z.number().int().nonnegative(),
  orgs: z.array(AutorecyclerOrgGeoSchema),
});

const R2KernelLedgerDocSchema = z.object({
  version: z.literal(1),
  source: z.string().min(1),
  month: z.string().regex(/^\d{4}-\d{2}$/u),
  entries: z.array(KernelUsageEntrySchema),
});

const R2WeberCacheDocSchema = z.object({
  version: z.literal(1),
  updatedAt: z.number().int().nonnegative(),
  entries: z.record(z.string(), WeberbrothersDetailCacheEntrySchema),
});

export interface MergeSummary<T> {
  readonly merged: T;
  readonly existingCount: number;
  readonly incomingCount: number;
  readonly mergedCount: number;
  readonly addedCount: number;
  readonly updatedCount: number;
  readonly unchanged: boolean;
}

export function mergeAutorecyclerOrgGeoRecords(
  existing: readonly AutorecyclerOrgGeo[],
  incoming: readonly AutorecyclerOrgGeo[],
): MergeSummary<readonly AutorecyclerOrgGeo[]> {
  const byOrg = new Map<string, AutorecyclerOrgGeo>(
    existing.map((org) => [org.orgLookup, org]),
  );
  let addedCount = 0;
  let updatedCount = 0;

  for (const org of incoming) {
    const prior = byOrg.get(org.orgLookup);
    if (!prior) {
      byOrg.set(org.orgLookup, org);
      addedCount += 1;
    } else if (JSON.stringify(prior) !== JSON.stringify(org)) {
      byOrg.set(org.orgLookup, org);
      updatedCount += 1;
    }
  }

  const merged = [...byOrg.values()].sort((a, b) =>
    a.orgLookup.localeCompare(b.orgLookup),
  );
  return {
    merged,
    existingCount: existing.length,
    incomingCount: incoming.length,
    mergedCount: merged.length,
    addedCount,
    updatedCount,
    unchanged: addedCount === 0 && updatedCount === 0,
  };
}

export function mergeWeberbrothersEntries(
  existing: Readonly<Record<string, WeberbrothersDetailCacheEntry>>,
  incoming: Readonly<Record<string, WeberbrothersDetailCacheEntry>>,
  nowMs: number,
): MergeSummary<Record<string, WeberbrothersDetailCacheEntry>> {
  const merged: Record<string, WeberbrothersDetailCacheEntry> = {};
  let existingLiveCount = 0;
  for (const [postId, entry] of Object.entries(existing)) {
    if (entry.expiresAt > nowMs) {
      merged[postId] = entry;
      existingLiveCount += 1;
    }
  }

  let incomingLiveCount = 0;
  let addedCount = 0;
  let updatedCount = 0;
  for (const [postId, entry] of Object.entries(incoming)) {
    if (entry.expiresAt <= nowMs) continue;
    incomingLiveCount += 1;
    const prior = merged[postId];
    if (!prior) {
      merged[postId] = entry;
      addedCount += 1;
    } else {
      const next: WeberbrothersDetailCacheEntry =
        entry.expiresAt >= prior.expiresAt ? entry : prior;
      if (JSON.stringify(prior) !== JSON.stringify(next)) {
        merged[postId] = next;
        updatedCount += 1;
      }
    }
  }

  const sortedEntries = Object.fromEntries(
    Object.entries(merged).sort(([a], [b]) => a.localeCompare(b)),
  );
  const expiredPruned = Object.keys(existing).length - existingLiveCount;
  return {
    merged: sortedEntries,
    existingCount: existingLiveCount,
    incomingCount: incomingLiveCount,
    mergedCount: Object.keys(sortedEntries).length,
    addedCount,
    updatedCount,
    unchanged: addedCount === 0 && updatedCount === 0 && expiredPruned === 0,
  };
}

export function mergeKernelLedgerEntries(
  existing: readonly KernelUsageEntry[],
  incoming: readonly KernelUsageEntry[],
): MergeSummary<readonly KernelUsageEntry[]> {
  const byId = new Map<string, KernelUsageEntry>(
    existing.map((entry) => [entry.id, entry]),
  );
  let addedCount = 0;
  let updatedCount = 0;

  for (const entry of incoming) {
    const prior = byId.get(entry.id);
    if (!prior) {
      byId.set(entry.id, entry);
      addedCount += 1;
      continue;
    }
    const next: KernelUsageEntry = {
      ...prior,
      ...entry,
      endedAt: entry.endedAt ?? prior.endedAt,
    };
    if (
      prior.endedAt !== next.endedAt ||
      prior.startedAt !== next.startedAt ||
      prior.mode !== next.mode ||
      prior.source !== next.source
    ) {
      byId.set(entry.id, next);
      updatedCount += 1;
    }
  }

  const merged = [...byId.values()].sort(
    (a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id),
  );
  return {
    merged,
    existingCount: existing.length,
    incomingCount: incoming.length,
    mergedCount: merged.length,
    addedCount,
    updatedCount,
    unchanged: addedCount === 0 && updatedCount === 0,
  };
}

export function computeKernelSpendUsd(
  entries: readonly KernelUsageEntry[],
  nowMs: number,
): number {
  return entries.reduce((total, row) => {
    const end =
      row.endedAt ?? Math.min(nowMs, row.startedAt + MAX_BROWSER_MS);
    const seconds = Math.max(0, end - row.startedAt) / 1_000;
    return total + seconds * KERNEL_USD_PER_SECOND[row.mode];
  }, 0);
}

export function parseExistingKernelLedgerStrict(
  rawText: string,
  source: string,
  month: string,
): readonly KernelUsageEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (cause) {
    throw new Error(
      `Refusing to overwrite corrupt Kernel ledger ${source}/${month}: invalid JSON (${String(cause)}).`,
    );
  }
  const checked = R2KernelLedgerDocSchema.safeParse(parsed);
  if (
    !checked.success ||
    checked.data.source !== source ||
    checked.data.month !== month
  ) {
    throw new Error(
      `Refusing to overwrite invalid Kernel ledger ${source}/${month}: schema or source/month mismatch.`,
    );
  }
  return checked.data.entries;
}

export function parseExistingWeberCacheStrict(
  rawGz: Uint8Array,
): Record<string, WeberbrothersDetailCacheEntry> {
  let parsed: unknown;
  try {
    const json = gunzipSync(rawGz).toString("utf8");
    parsed = JSON.parse(json);
  } catch (cause) {
    throw new Error(
      `Refusing to overwrite corrupt Weber Brothers detail cache in R2: ${String(cause)}.`,
    );
  }
  const checked = R2WeberCacheDocSchema.safeParse(parsed);
  if (!checked.success) {
    throw new Error(
      `Refusing to overwrite invalid Weber Brothers detail cache in R2: ${checked.error.message}`,
    );
  }
  return checked.data.entries;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function legacyBlobPathForUrgiisSeed(tenant: string, r2Path: string): string {
  const prefix = `${URGIIS_CENSUS_SEED_PREFIX}${tenant}/`;
  const filename = r2Path.startsWith(prefix) ? r2Path.slice(prefix.length) : r2Path;
  return `ingestion-runs/census-seed-${tenant}/urgiis/checkpoint-state/${filename}`;
}

interface R2Client {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, body: Uint8Array | string, contentType: string): Promise<void>;
}

function createCloudflareApiR2Client(
  accountId: string,
  apiToken: string,
  bucket: string,
): R2Client {
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${bucket}/objects`;
  const auth = { Authorization: `Bearer ${apiToken}` };
  return {
    async get(key) {
      const res = await fetch(`${base}/${encodeURIComponent(key)}`, {
        headers: auth,
      });
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new Error(
          `R2 GET ${bucket}/${key} failed with HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`,
        );
      }
      return new Uint8Array(await res.arrayBuffer());
    },
    async put(key, body, contentType) {
      const payload: BodyInit =
        typeof body === "string" ? body : new Blob([new Uint8Array(body)]);
      const res = await fetch(`${base}/${encodeURIComponent(key)}`, {
        method: "PUT",
        headers: { ...auth, "content-type": contentType },
        body: payload,
      });
      if (!res.ok) {
        throw new Error(
          `R2 PUT ${bucket}/${key} failed with HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`,
        );
      }
    },
  };
}

function loadJsonFileIfExists(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  return typeof parsed === "object" && parsed !== null
    ? (parsed as Record<string, unknown>)
    : {};
}

function readSecret(
  envKey: string,
  fallbackObj: Record<string, unknown>,
  fallbackKey = envKey,
): string {
  const fromEnv = process.env[envKey]?.trim();
  if (fromEnv) return fromEnv;
  const fromFile = fallbackObj[fallbackKey];
  if (typeof fromFile === "string" && fromFile.trim().length > 0) {
    return fromFile.trim();
  }
  throw new Error(`Missing required credential ${envKey}.`);
}

async function runCli() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const monthArg = args
    .find((a) => a.startsWith("--month="))
    ?.slice("--month=".length);
  const bucketArg = args
    .find((a) => a.startsWith("--bucket="))
    ?.slice("--bucket=".length);

  const nowMs = Date.now();
  const month = monthArg ?? new Date(nowMs).toISOString().slice(0, 7);
  if (!/^\d{4}-\d{2}$/u.test(month)) {
    throw new Error(`Invalid --month value "${month}"; expected YYYY-MM.`);
  }
  const [yearNum, monthNum] = month.split("-").map(Number);
  const monthStartMs = Date.UTC(yearNum ?? 2026, (monthNum ?? 1) - 1, 1);
  const nextMonthStartMs = Date.UTC(yearNum ?? 2026, monthNum ?? 1, 1);

  const cfFile = loadJsonFileIfExists(
    "/home/augie/.local/state/junkyard-index/access/cloudflare-alchemy.json",
  );
  const prodFile = loadJsonFileIfExists(
    "/home/augie/.local/state/junkyard-index/access/production-deploy.json",
  );

  const accountId = readSecret("CLOUDFLARE_ACCOUNT_ID", cfFile, "accountId");
  const apiToken = readSecret("CLOUDFLARE_API_TOKEN", cfFile, "apiToken");
  if (accountId !== PERSONAL_CLOUDFLARE_ACCOUNT_ID) {
    throw new Error(
      `Refusing to run against unexpected Cloudflare account ${accountId} (expected personalCloudflare ${PERSONAL_CLOUDFLARE_ACCOUNT_ID}).`,
    );
  }
  const bucket = bucketArg ?? DEFAULT_PRODUCTION_HANDOFF_BUCKET;
  const tursoUrl = readSecret("TURSO_DATABASE_URL", prodFile);
  const tursoToken = readSecret("TURSO_AUTH_TOKEN", prodFile);
  const upstashUrl = readSecret("UPSTASH_REDIS_REST_URL", prodFile);
  const upstashToken = readSecret("UPSTASH_REDIS_REST_TOKEN", prodFile);
  const blobToken = readSecret("BLOB_READ_WRITE_TOKEN", prodFile);

  const r2 = createCloudflareApiR2Client(accountId, apiToken, bucket);
  const turso = createClient({ url: tursoUrl, authToken: tursoToken });
  const redis = new Redis({ url: upstashUrl, token: upstashToken });

  try {
    // 1. autorecycler_org_geo (Turso -> R2)
    const tursoGeoRes = await turso.execute(
      `SELECT org_lookup, lat, lng, location_name, location_city, state, state_abbr, address, resolution_version
       FROM autorecycler_org_geo`,
    );
    const tursoOrgs: AutorecyclerOrgGeo[] = [];
    let nonV1OrgRows = 0;
    for (const row of tursoGeoRes.rows) {
      const version = Number(row.resolution_version ?? 0);
      if (version !== 1) {
        nonV1OrgRows += 1;
        continue;
      }
      const parsed = AutorecyclerOrgGeoSchema.parse({
        orgLookup: String(row.org_lookup),
        lat: Number(row.lat),
        lng: Number(row.lng),
        locationName: String(row.location_name),
        locationCity: String(row.location_city),
        state: String(row.state),
        stateAbbr: String(row.state_abbr),
        ...(typeof row.address === "string" && row.address.length > 0
          ? { address: row.address }
          : {}),
      });
      tursoOrgs.push(parsed);
    }

    const r2OrgBytes = await r2.get(AUTORECYCLER_ORG_GEO_KEY);
    const existingOrgs: readonly AutorecyclerOrgGeo[] = r2OrgBytes
      ? R2AutorecyclerDocSchema.parse(
          JSON.parse(new TextDecoder().decode(r2OrgBytes)),
        ).orgs
      : [];
    const orgMerge = mergeAutorecyclerOrgGeoRecords(existingOrgs, tursoOrgs);
    let orgR2AfterCount = orgMerge.existingCount;
    if (apply && (!orgMerge.unchanged || r2OrgBytes === null)) {
      await r2.put(
        AUTORECYCLER_ORG_GEO_KEY,
        JSON.stringify({
          version: 1,
          updatedAt: nowMs,
          orgs: orgMerge.merged,
        }),
        "application/json",
      );
      const readback = await r2.get(AUTORECYCLER_ORG_GEO_KEY);
      orgR2AfterCount = readback
        ? R2AutorecyclerDocSchema.parse(
            JSON.parse(new TextDecoder().decode(readback)),
          ).orgs.length
        : 0;
    }

    // 2. weberbrothers detail cache (Upstash -> R2)
    const upstashKeys: string[] = [];
    let cursor = "0";
    do {
      const [nextCursor, keys] = await redis.scan(cursor, {
        match: `${WEBERBROTHERS_DETAIL_CACHE_PREFIX}*`,
        count: 500,
      });
      cursor = String(nextCursor);
      for (const k of keys) upstashKeys.push(String(k));
    } while (cursor !== "0");
    const uniqueUpstashKeys = [...new Set(upstashKeys)];

    const upstashEntries: Record<string, WeberbrothersDetailCacheEntry> = {};
    let upstashInvalid = 0;
    let upstashExpired = 0;
    const BATCH = 100;
    for (let offset = 0; offset < uniqueUpstashKeys.length; offset += BATCH) {
      const batch = uniqueUpstashKeys.slice(offset, offset + BATCH);
      const pipe = redis.pipeline();
      for (const key of batch) {
        pipe.get(key);
        pipe.pttl(key);
      }
      const results = await pipe.exec<unknown[]>();
      for (let i = 0; i < batch.length; i += 1) {
        const key = batch[i];
        if (!key) continue;
        const postId = key.slice(WEBERBROTHERS_DETAIL_CACHE_PREFIX.length);
        const rawVal = results[i * 2];
        const rawPttl = Number(results[i * 2 + 1] ?? -1);
        if (rawVal === null || rawVal === undefined) continue;
        if (rawPttl <= 0 && rawPttl !== -1) {
          upstashExpired += 1;
          continue;
        }
        const expiresAt =
          rawPttl === -1 ? nowMs + 90 * 86_400_000 : nowMs + rawPttl;
        let candidate: unknown = rawVal;
        if (typeof rawVal === "string") {
          try {
            candidate = JSON.parse(rawVal);
          } catch {
            upstashInvalid += 1;
            continue;
          }
        }
        const parsed = WeberbrothersRecordSchema.safeParse(candidate);
        if (!parsed.success) {
          upstashInvalid += 1;
          continue;
        }
        upstashEntries[postId] = { expiresAt, record: parsed.data };
      }
    }

    const r2WeberBytes = await r2.get(WEBERBROTHERS_DETAIL_CACHE_KEY);
    const existingWeber = r2WeberBytes
      ? parseExistingWeberCacheStrict(r2WeberBytes)
      : {};
    const weberMerge = mergeWeberbrothersEntries(
      existingWeber,
      upstashEntries,
      nowMs,
    );
    let weberR2AfterCount = weberMerge.existingCount;
    let weberGzBytes = r2WeberBytes?.byteLength ?? 0;
    if (apply && (!weberMerge.unchanged || r2WeberBytes === null)) {
      const rawBuf = Buffer.from(
        JSON.stringify({
          version: 1,
          updatedAt: nowMs,
          entries: weberMerge.merged,
        }),
        "utf8",
      );
      const gz = new Uint8Array(gzipSync(rawBuf));
      await r2.put(WEBERBROTHERS_DETAIL_CACHE_KEY, gz, "application/gzip");
      const readback = await r2.get(WEBERBROTHERS_DETAIL_CACHE_KEY);
      weberGzBytes = readback?.byteLength ?? 0;
      weberR2AfterCount = readback
        ? Object.keys(parseExistingWeberCacheStrict(readback)).length
        : 0;
    }

    // 3. kernel_browser_usage (Turso -> R2, per metered source for target month)
    const kernelReports: Record<string, unknown> = {};
    for (const source of METERED_KERNEL_SOURCES) {
      const key = `kernel-usage/v1/${source}/${month}.json`;
      const tursoRowsRes = await turso.execute({
        sql: `SELECT id, source, mode, started_at, ended_at
              FROM kernel_browser_usage
              WHERE source = ? AND started_at >= ? AND started_at < ?
              ORDER BY started_at ASC`,
        args: [source, monthStartMs, nextMonthStartMs],
      });
      const incoming: KernelUsageEntry[] = tursoRowsRes.rows.map((row) =>
        KernelUsageEntrySchema.parse({
          id: String(row.id),
          source: String(row.source),
          mode: row.mode === "headful" ? "headful" : "headless",
          startedAt: Number(row.started_at),
          endedAt:
            row.ended_at === null || row.ended_at === undefined
              ? null
              : Number(row.ended_at),
        }),
      );

      const r2Bytes = await r2.get(key);
      const existing = r2Bytes
        ? parseExistingKernelLedgerStrict(
            new TextDecoder().decode(r2Bytes),
            source,
            month,
          )
        : [];
      const merged = mergeKernelLedgerEntries(existing, incoming);
      let r2AfterCount = merged.existingCount;
      if (apply && (!merged.unchanged || r2Bytes === null)) {
        await r2.put(
          key,
          JSON.stringify({
            version: 1,
            source,
            month,
            entries: merged.merged,
          }),
          "application/json",
        );
        const readback = await r2.get(key);
        r2AfterCount = readback
          ? parseExistingKernelLedgerStrict(
              new TextDecoder().decode(readback),
              source,
              month,
            ).length
          : 0;
      }

      kernelReports[source] = {
        key,
        tursoCount: merged.incomingCount,
        r2BeforeCount: merged.existingCount,
        mergedCount: merged.mergedCount,
        addedCount: merged.addedCount,
        updatedCount: merged.updatedCount,
        r2AfterCount,
        tursoSpendUsd: Number(computeKernelSpendUsd(incoming, nowMs).toFixed(4)),
        r2BeforeSpendUsd: Number(
          computeKernelSpendUsd(existing, nowMs).toFixed(4),
        ),
        mergedSpendUsd: Number(
          computeKernelSpendUsd(merged.merged, nowMs).toFixed(4),
        ),
        unchanged: merged.unchanged,
      };
    }

    // 4. URGIIS_CENSUS_SEEDS (Vercel Blob -> R2 byte-for-byte SHA-256 verified)
    const urgiisSeedReports: Record<string, unknown> = {};
    let urgiisVerifiedMatches = 0;
    for (const [tenant, seed] of URGIIS_CENSUS_SEEDS.entries()) {
      const legacyPath = legacyBlobPathForUrgiisSeed(tenant, seed.path);
      const blob = await getVercelBlob(legacyPath, {
        access: "private",
        token: blobToken,
      });
      if (!blob || blob.statusCode !== 200) {
        throw new Error(
          `Missing Vercel Blob seed ${legacyPath} for URG IIS tenant ${tenant}.`,
        );
      }
      const sourceBytes = new Uint8Array(
        await new Response(blob.stream).arrayBuffer(),
      );
      const sourceSha = sha256Hex(sourceBytes);

      const r2BeforeBytes = await r2.get(seed.path);
      const r2BeforeSha = r2BeforeBytes ? sha256Hex(r2BeforeBytes) : null;
      let r2AfterSha = r2BeforeSha;
      let copied = false;

      if (apply && r2BeforeSha !== sourceSha) {
        await r2.put(seed.path, sourceBytes, "application/gzip");
        const readback = await r2.get(seed.path);
        r2AfterSha = readback ? sha256Hex(readback) : null;
        if (r2AfterSha !== sourceSha) {
          throw new Error(
            `SHA-256 readback mismatch for ${seed.path}: expected ${sourceSha}, got ${String(r2AfterSha)}.`,
          );
        }
        copied = true;
      }

      const shaMatches = r2AfterSha === sourceSha;
      if (shaMatches) urgiisVerifiedMatches += 1;
      urgiisSeedReports[tenant] = {
        r2Key: seed.path,
        bytes: sourceBytes.byteLength,
        sourceSha256: sourceSha,
        r2BeforeMatches: r2BeforeSha === sourceSha,
        r2AfterMatches: shaMatches,
        copied,
      };
    }

    const summary = {
      mode: apply ? "apply" : "dry-run",
      recordedAt: new Date(nowMs).toISOString(),
      accountId,
      bucket,
      month,
      legacyMutations: 0,
      autorecyclerOrgGeo: {
        key: AUTORECYCLER_ORG_GEO_KEY,
        tursoV1Count: orgMerge.incomingCount,
        tursoNonV1Skipped: nonV1OrgRows,
        r2BeforeCount: orgMerge.existingCount,
        mergedCount: orgMerge.mergedCount,
        addedCount: orgMerge.addedCount,
        updatedCount: orgMerge.updatedCount,
        r2AfterCount: orgR2AfterCount,
        unchanged: orgMerge.unchanged,
      },
      weberbrothersDetailCache: {
        key: WEBERBROTHERS_DETAIL_CACHE_KEY,
        upstashKeysScanned: uniqueUpstashKeys.length,
        upstashValidLiveCount: weberMerge.incomingCount,
        upstashInvalidSkipped: upstashInvalid,
        upstashExpiredSkipped: upstashExpired,
        r2BeforeCount: weberMerge.existingCount,
        mergedCount: weberMerge.mergedCount,
        addedCount: weberMerge.addedCount,
        updatedCount: weberMerge.updatedCount,
        r2AfterCount: weberR2AfterCount,
        r2GzBytes: weberGzBytes,
        unchanged: weberMerge.unchanged,
      },
      kernelBrowserUsage: kernelReports,
      urgiisCensusSeeds: {
        expectedCount: URGIIS_CENSUS_SEEDS.size,
        verifiedSha256Matches: urgiisVerifiedMatches,
        tenants: urgiisSeedReports,
      },
    };

    console.log(JSON.stringify(summary, null, 2));
  } finally {
    turso.close();
  }
}

if (import.meta.main) {
  runCli().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
