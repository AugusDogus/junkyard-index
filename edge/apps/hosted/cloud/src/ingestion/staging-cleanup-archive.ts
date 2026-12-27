import { createHash } from "node:crypto";
import { RuntimeContext } from "alchemy";
import { Cause, Clock, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { IngestionDay } from "./contracts.ts";
import type { HandoffBucket } from "./handoff-store.ts";

export const STAGING_CLEANUP_ARCHIVE_PREFIX = "staging-cleanup-archive/v1/";

const PAGE = 2_000;
const nat = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
const hex64 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

const ArchiveManifest = Schema.Struct({
  version: Schema.Literal(1),
  format: Schema.Literal("ndjson+gzip"),
  source: Schema.NonEmptyString,
  day: IngestionDay,
  runId: Schema.NonEmptyString,
  archiveKey: Schema.NonEmptyString,
  counts: Schema.Struct({ vehicles: nat, observations: nat, yards: nat, total: nat }),
  compressedBytes: nat,
  compressedSha256: hex64,
  uncompressedBytes: nat,
  uncompressedSha256: hex64,
});

type ArchiveManifest = typeof ArchiveManifest.Type;

type Counts = { vehicles: number; observations: number; yards: number };

type LineRow = { line: string; k1: string; k2: string };

type RunRef = { source: string; day: typeof IngestionDay.Type; runId: string };

const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(ArchiveManifest));
const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const fail = (reason: string) => ({ status: "failed" as const, reason });
const safe = (v: string) => v.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 128);

const archiveDir = (r: RunRef) =>
  `${STAGING_CLEANUP_ARCHIVE_PREFIX}${r.day}/${safe(r.source)}/${safe(r.runId)}-${sha256(`${r.source}\0${r.day}\0${r.runId}`).slice(0, 12)}`;

export const stagingCleanupArchiveManifestKey = (
  day: typeof IngestionDay.Type,
  source: string,
  runId: string,
) => `${archiveDir({ day, source, runId })}/manifest.json`;

async function verifyGzip(
  raw: Uint8Array<ArrayBuffer>,
  m: ArchiveManifest,
): Promise<string | null> {
  if (raw.byteLength !== m.compressedBytes || sha256(raw) !== m.compressedSha256)
    return "Compressed SHA-256 mismatch";

  try {
    const reader = new Blob([raw])
      .stream()
      .pipeThrough(new DecompressionStream("gzip"))
      .getReader();

    const hash = createHash("sha256");
    let [bytes, lines, last] = [0, 0, 0];

    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      bytes += r.value.byteLength;
      hash.update(r.value);
      last = r.value.at(-1) ?? last;

      for (let p = r.value.indexOf(10); p !== -1; p = r.value.indexOf(10, p + 1)) lines += 1;
    }

    if (bytes !== m.uncompressedBytes || hash.digest("hex") !== m.uncompressedSha256)
      return "Uncompressed SHA-256 mismatch";

    return bytes === 0 || last !== 10 || lines !== m.counts.total
      ? `Decompressed row count mismatch (expected ${m.counts.total}, got ${lines})`
      : null;
  } catch (e) {
    return `Gunzip failed: ${e instanceof Error ? e.message : String(e)}`;
  }
}

const verifyObject = (bucket: HandoffBucket, m: ArchiveManifest) =>
  Effect.gen(function* () {
    const obj = yield* bucket.get(m.archiveKey);

    if (!obj) return `Read-back missing at ${m.archiveKey}`;

    const raw = obj.arrayBuffer
      ? new Uint8Array(yield* obj.arrayBuffer())
      : new TextEncoder().encode(yield* obj.text());

    return yield* Effect.promise(() => verifyGzip(raw, m));
  });

const readVerified = (
  bucket: HandoffBucket,
  key: string,
  r: RunRef,
  min: Counts,
  alreadyVerifiedKey?: string,
) =>
  Effect.gen(function* () {
    const obj = yield* bucket.get(key);

    if (!obj) return { status: "absent" as const };

    const m = Option.getOrNull(decodeManifest(yield* obj.text()));
    const total = m ? m.counts.vehicles + m.counts.observations + m.counts.yards : 0;

    if (
      !m ||
      m.source !== r.source ||
      m.day !== r.day ||
      m.runId !== r.runId ||
      m.counts.total !== total ||
      total <= 0 ||
      m.archiveKey !== `${archiveDir(r)}/${m.compressedSha256}.ndjson.gz`
    )
      return fail("Invalid archive manifest");

    if (m.archiveKey !== alreadyVerifiedKey) {
      const err = yield* verifyObject(bucket, m);

      if (err !== null) return fail(err);
    }

    return min.vehicles > m.counts.vehicles ||
      min.observations > m.counts.observations ||
      min.yards > m.counts.yards
      ? fail("Existing archive counts are below remaining DB counts")
      : { status: "valid" as const, manifest: m };
  });

const runR2 = <A>(eff: Effect.Effect<A, unknown, RuntimeContext>) =>
  eff.pipe(
    Effect.provide(RuntimeContext.phantom),
    Effect.catchCause((c) =>
      Cause.hasInterruptsOnly(c)
        ? Effect.interrupt
        : Effect.succeed(fail(Cause.pretty(c).slice(0, 500))),
    ),
  );

const readCounts = (sql: SqlClient.SqlClient, r: RunRef) =>
  sql<Counts>`SELECT
    (SELECT count(*)::integer FROM inventory.source_census_vehicle WHERE source=${r.source} AND day=${r.day}::date AND run_id=${r.runId}) AS vehicles,
    (SELECT count(*)::integer FROM inventory.source_census_observation WHERE source=${r.source} AND day=${r.day}::date AND run_id=${r.runId}) AS observations,
    (SELECT count(*)::integer FROM inventory.source_census_yard WHERE source=${r.source} AND day=${r.day}::date AND run_id=${r.runId}) AS yards`.pipe(
    Effect.map((rows) => rows[0] ?? null),
  );

/** Exports an abandoned run's staging rows to gzip NDJSON in R2 and verifies by streaming read-back before any delete. */
export const ensureStagingRunArchived = Effect.fnUntraced(function* (
  bucket: HandoffBucket,
  run: RunRef,
  deadlineMs?: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const manifestKey = stagingCleanupArchiveManifestKey(run.day, run.source, run.runId);
  const pre = yield* readCounts(sql, run);

  const ready = (archiveStatus: "exported" | "reused", m: ArchiveManifest) => ({
    status: "ready" as const,
    meta: {
      archiveKey: m.archiveKey,
      archiveManifestKey: manifestKey,
      archiveSha256: m.compressedSha256,
      archiveStatus,
    },
  });

  if (!pre || pre.vehicles + pre.observations + pre.yards === 0)
    return { status: "ineligible" as const };

  const existing = yield* runR2(readVerified(bucket, manifestKey, run, pre));

  if (existing.status !== "absent")
    return existing.status === "valid" ? ready("reused", existing.manifest) : existing;

  const gzip = new CompressionStream("gzip");
  const writer = gzip.writable.getWriter();
  const compressed = new Response(gzip.readable).arrayBuffer();
  const encoder = new TextEncoder();
  const hash = createHash("sha256");
  const counts = [0, 0, 0];
  let uncompressedBytes = 0;

  const fetchers = [
    (k1: string | null) =>
      sql<LineRow>`SELECT json_build_object('table','source_census_yard','row',json_build_object('source',source,'day',to_char(day,'YYYY-MM-DD'),'runId',run_id,'code',code,'ordinal',ordinal,'data',data))::text AS line, code AS k1, '' AS k2 FROM inventory.source_census_yard WHERE source=${run.source} AND day=${run.day}::date AND run_id=${run.runId} ${k1 !== null ? sql`AND code>${k1}` : sql``} ORDER BY code ASC LIMIT ${PAGE}`,
    (k1: string | null) =>
      sql<LineRow>`SELECT json_build_object('table','source_census_vehicle','row',json_build_object('source',source,'day',to_char(day,'YYYY-MM-DD'),'runId',run_id,'vin',vin,'code',code,'ordinal',ordinal,'position',position,'arrivalMs',arrival_ms::text,'data',data))::text AS line, vin AS k1, '' AS k2 FROM inventory.source_census_vehicle WHERE source=${run.source} AND day=${run.day}::date AND run_id=${run.runId} ${k1 !== null ? sql`AND vin>${k1}` : sql``} ORDER BY vin ASC LIMIT ${PAGE}`,
    (k1: string | null, k2: string) =>
      sql<LineRow>`SELECT json_build_object('table','source_census_observation','row',json_build_object('source',source,'day',to_char(day,'YYYY-MM-DD'),'runId',run_id,'vin',vin,'code',code))::text AS line, vin AS k1, code AS k2 FROM inventory.source_census_observation WHERE source=${run.source} AND day=${run.day}::date AND run_id=${run.runId} ${k1 !== null ? sql`AND (vin,code)>(${k1},${k2})` : sql``} ORDER BY vin ASC, code ASC LIMIT ${PAGE}`,
  ] as const;

  const abort = () => Effect.promise(() => writer.abort().catch(() => undefined));

  for (const [idx, fetchPage] of fetchers.entries()) {
    let [k1, k2]: [string | null, string] = [null, ""];

    while (true) {
      if (deadlineMs !== undefined && (yield* Clock.currentTimeMillis) >= deadlineMs) {
        yield* abort();

        return { status: "deadline_exceeded" as const };
      }

      const page: readonly LineRow[] = yield* fetchPage(k1, k2);

      if (page.length === 0) break;

      const lastRow = page[page.length - 1];
      counts[idx] = (counts[idx] ?? 0) + page.length;
      [k1, k2] = [lastRow?.k1 ?? k1, lastRow?.k2 ?? k2];
      const encoded = encoder.encode(`${page.map((row) => row.line).join("\n")}\n`);
      uncompressedBytes += encoded.byteLength;
      hash.update(encoded);
      yield* Effect.promise(() => writer.write(encoded));

      if (page.length < PAGE) break;
    }
  }

  const [yards = 0, vehicles = 0, observations = 0] = counts;
  const post = yield* readCounts(sql, run);

  if (
    !post ||
    post.vehicles !== vehicles ||
    post.observations !== observations ||
    post.yards !== yards
  ) {
    yield* abort();

    return fail("Staging row counts changed during pre-delete export");
  }

  yield* Effect.promise(() => writer.close());
  const bytes = new Uint8Array(yield* Effect.promise(() => compressed));
  const compressedSha256 = sha256(bytes);

  const manifest: ArchiveManifest = {
    ...run,
    version: 1,
    format: "ndjson+gzip",
    archiveKey: `${archiveDir(run)}/${compressedSha256}.ndjson.gz`,
    counts: { vehicles, observations, yards, total: vehicles + observations + yards },
    compressedBytes: bytes.byteLength,
    compressedSha256,
    uncompressedBytes,
    uncompressedSha256: hash.digest("hex"),
  };

  return yield* runR2(
    Effect.gen(function* () {
      yield* bucket.put(manifest.archiveKey, bytes, {
        httpMetadata: { contentType: "application/gzip" },
      });

      const err = yield* verifyObject(bucket, manifest);

      if (err !== null) return fail(err);

      yield* bucket.put(manifestKey, JSON.stringify(manifest), {
        httpMetadata: { contentType: "application/json" },
        onlyIf: { etagDoesNotMatch: "*" },
      });

      const committed = yield* readVerified(
        bucket,
        manifestKey,
        run,
        manifest.counts,
        manifest.archiveKey,
      );

      return committed.status !== "valid"
        ? fail(committed.status === "failed" ? committed.reason : "Read-back manifest missing")
        : ready(
            committed.manifest.archiveKey === manifest.archiveKey ? "exported" : "reused",
            committed.manifest,
          );
    }),
  );
});
