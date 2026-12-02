import { createClient } from "@libsql/client/web";
import { get } from "@vercel/blob";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { CALTON_MAX_BODY_BYTES } from "../../src/server/ingestion/calton-client";
import {
  CALTON_ROOT,
  CALTON_MAKES,
} from "../../src/server/ingestion/calton-contract";
import {
  CALTON_MAX_REQUESTS,
  CALTON_MAX_TOTAL_BYTES,
} from "../../src/server/ingestion/calton-cursor";
import { caltonOwnedUrl } from "../../src/server/ingestion/calton-html";
import { caltonBodyKey } from "../../src/server/ingestion/calton-ordinary-retention";

const millisecondsPerDay = 86_400_000;
const timestamp = z.number().int().positive().max(8_640_000_000_000_000);
const positive = z.number().int().positive().safe();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const Prior = z.object({
  runId: z.string().uuid(),
  sourceRunId: z.string().min(1),
  publishedAt: timestamp,
  accepted: positive,
});
const OrdinaryEvidence = z.object({
  inventorySha256: digest,
  documents: z
    .array(
      z.object({
        url: z
          .string()
          .max(1000)
          .refine((url) => caltonOwnedUrl(url)?.href === url),
        sha256: digest,
        bytes: positive.max(CALTON_MAX_BODY_BYTES),
      }),
    )
    .min(4)
    .max(CALTON_MAX_REQUESTS),
});
const Accepted = Prior.extend({
  startedAt: timestamp,
  completedAt: timestamp,
  commitStartedAt: timestamp,
  requests: positive.max(CALTON_MAX_REQUESTS),
  pages: positive,
  bytes: positive.max(CALTON_MAX_TOTAL_BYTES),
  recordsProcessed: positive,
  recordsRejected: z.number().int().nonnegative(),
  duplicateVehicles: z.number().int().nonnegative(),
  cursorDay: z.number().int().nonnegative(),
  cursorPhase: z.literal("complete"),
  cursorSha256: digest,
  archive: z.string().nullable(),
});
const sha256 = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest("hex");

async function main() {
  const [day, root] = process.argv.slice(2);
  const from = Date.parse(day + "T00:00:00Z");
  if (
    !day ||
    !root ||
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    !Number.isFinite(from) ||
    new Date(from).toISOString().slice(0, 10) !== day ||
    from + millisecondsPerDay > Date.now()
  )
    throw new Error(
      "Pass a closed UTC schedule day and a new private archive directory.",
    );

  const { TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, BLOB_READ_WRITE_TOKEN } =
    process.env;
  if (!TURSO_DATABASE_URL || !TURSO_AUTH_TOKEN)
    throw new Error(
      "Load project-scoped Turso read access in the local environment.",
    );

  const db = createClient({
    url: TURSO_DATABASE_URL,
    authToken: TURSO_AUTH_TOKEN,
  });
  const currentRun = await db.execute({
    sql: `SELECT r.id runId,s.id sourceRunId,s.started_at startedAt,s.completed_at completedAt,
      r.commit_started_at commitStartedAt,r.inventory_published_at publishedAt,s.unique_vehicles accepted,
      s.pages_processed pages,s.vehicles_processed recordsProcessed,s.rejected_vehicles recordsRejected,
      s.duplicate_vehicles duplicateVehicles,json_extract(s.next_cursor,'$.requests') requests,
      json_extract(s.next_cursor,'$.bytes') bytes,json_extract(s.next_cursor,'$.phase') cursorPhase,
      json_extract(s.next_cursor,'$.census.day') cursorDay,json_extract(s.next_cursor,'$.checksum') cursorSha256,
      json_extract(s.next_cursor,'$.ordinaryArchive') archive
      FROM ingestion_source_run s INDEXED BY ingestion_source_run_source_started_at_idx
      JOIN ingestion_run r ON r.id=s.run_id
      WHERE s.source='calton' AND r.schedule_key=? AND s.started_at>=? AND s.started_at<?
        AND s.status='success' AND s.acceptance_status='accepted' AND r.inventory_published_at IS NOT NULL
      LIMIT 2`,
    args: [day, from, from + millisecondsPerDay],
  });
  const [current] = z.tuple([Accepted]).parse(currentRun.rows);
  if (!current.archive)
    throw new Error(
      "The accepted Calton cursor has no retained ordinary body manifest. Hold this day.",
    );

  const { documents, inventorySha256 } = OrdinaryEvidence.parse(
    JSON.parse(current.archive),
  );
  const routes = new Set(documents.map(({ url }) => url));
  if (
    current.requests !== current.pages ||
    current.requests !== routes.size ||
    documents.length !== routes.size ||
    !routes.has(CALTON_ROOT) ||
    !routes.has(CALTON_MAKES) ||
    current.bytes !==
      documents.reduce((total, document) => total + document.bytes, 0) ||
    current.cursorDay !== Math.floor(from / millisecondsPerDay) ||
    current.recordsProcessed !==
      current.accepted + current.recordsRejected + current.duplicateVehicles
  )
    throw new Error(
      "The accepted Calton cursor and legacy run disagree. Hold this day.",
    );

  const priorRun = await db.execute({
    sql: `SELECT r.id runId,s.id sourceRunId,r.inventory_published_at publishedAt,s.unique_vehicles accepted
      FROM ingestion_source_run s INDEXED BY ingestion_source_run_source_started_at_idx
      JOIN ingestion_run r ON r.id=s.run_id
      WHERE s.source='calton' AND s.started_at>=? AND s.started_at<?
        AND s.status='success' AND s.acceptance_status='accepted' AND r.inventory_published_at<?
      ORDER BY r.inventory_published_at DESC LIMIT 2`,
    args: [from - 7 * millisecondsPerDay, current.startedAt, current.startedAt],
  });
  const [predecessor, following] = z
    .tuple([Prior])
    .rest(Prior)
    .parse(priorRun.rows);
  if (following?.publishedAt === predecessor.publishedAt)
    throw new Error(
      "The previous Calton acceptance is ambiguous. Resolve its production ledger before replay.",
    );

  if (!BLOB_READ_WRITE_TOKEN)
    throw new Error(
      "Load project-scoped private Blob access to read the accepted response archive.",
    );

  await mkdir(root, { mode: 0o700 });

  for (let offset = 0; offset < documents.length; offset += 6) {
    await Promise.all(
      documents
        .slice(offset, offset + 6)
        .map(async ({ url, sha256: expected, bytes }) => {
          const path = caltonBodyKey(current.runId, url, expected);
          const object = await get(path, {
            token: BLOB_READ_WRITE_TOKEN,
            access: "private",
            useCache: false,
            abortSignal: AbortSignal.timeout(20_000),
            headers: { "accept-encoding": "identity" },
          });
          if (
            object?.statusCode !== 200 ||
            object.blob.pathname !== path ||
            object.blob.size < 1 ||
            object.blob.size > CALTON_MAX_BODY_BYTES + 2048
          ) {
            await object?.stream?.cancel();
            throw new Error(
              "An accepted Calton response is absent from private Blob. Hold this day.",
            );
          }
          const gzip = new Uint8Array(
            await new Response(object.stream).arrayBuffer(),
          );
          if (gzip.byteLength !== object.blob.size)
            throw new Error(
              "Calton compressed body length differs from Blob metadata.",
            );
          const raw = gunzipSync(gzip, { maxOutputLength: bytes });
          if (raw.length !== bytes || sha256(raw) !== expected)
            throw new Error(
              "Calton retained body differs from the winning connector input. Hold this day.",
            );

          const target = join(root, "document", sha256(url), expected);
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          await writeFile(target, raw, { flag: "wx", mode: 0o600 });
        }),
    );
  }
  const manifest = JSON.stringify({
    source: "calton",
    day,
    legacyRunId: current.runId,
    sourceRunId: current.sourceRunId,
    startedAt: current.startedAt,
    completedAt: current.completedAt,
    ordinaryClock: {
      commitStartedAt: current.commitStartedAt,
      publishedAt: current.publishedAt,
    },
    predecessor,
    cursorSha256: current.cursorSha256,
    requests: current.requests,
    bytes: current.bytes,
    accepted: current.accepted,
    recordsProcessed: current.recordsProcessed,
    recordsRejected: current.recordsRejected,
    duplicateVehicles: current.duplicateVehicles,
    inventorySha256,
    documents,
  });
  await writeFile(join(root, "manifest.json"), manifest, {
    flag: "wx",
    mode: 0o600,
  });
  const release = {
    day,
    candidateRunId: randomUUID(),
    legacyRunId: current.runId,
    manifestSha256: sha256(manifest),
  };
  await writeFile(join(root, "release.json"), JSON.stringify(release) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  console.log(
    JSON.stringify({
      day,
      accepted: current.accepted,
      predecessorAccepted: predecessor.accepted,
      requests: current.requests,
      bytes: current.bytes,
    }),
  );
}

await main();
