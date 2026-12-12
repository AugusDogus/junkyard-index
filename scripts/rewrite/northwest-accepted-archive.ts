import { createClient } from "@libsql/client/web";
import { get, list } from "@vercel/blob";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod/v4";
import {
  NORTHWEST_MAX_CURSOR_BYTES,
  NORTHWEST_MAX_REQUESTS,
  type NorthwestCensus,
  NorthwestCursorSchema,
} from "../../src/server/ingestion/northwest-cursor";
import { northwestHash } from "../../src/server/ingestion/northwest-parser";
import { NorthwestSnapshot } from "../../src/server/ingestion/northwest-snapshot";
import {
  NORTHWEST_LOCATION,
  NORTHWEST_ORIGIN,
  NORTHWEST_YARD,
} from "../../src/server/ingestion/northwest-yard-metadata";
import {
  compileOrdinaryProviderArchive,
  ordinaryProviderDigest as hash,
  ordinaryProviderSnapshotDigest,
} from "../../src/server/ingestion/ordinary-provider-archive";
import { boundedBody } from "../../src/server/rewrite-receipts/http";

const dayMs = 86_400_000;
const maxSegment = 25 * 1024 * 1024;
const natural = z.number().int().nonnegative().safe();
const clock = natural.min(1).max(8_640_000_000_000_000);
const run = z.object({
  runId: z.uuid(),
  sourceRunId: z.string().min(1),
  day: z.string(),
  startedAt: clock,
  completedAt: clock,
  commitStartedAt: clock,
  publishedAt: clock,
  accepted: natural.min(1),
  pages: natural.min(1).max(NORTHWEST_MAX_REQUESTS),
  recordsProcessed: natural.min(1),
  recordsRejected: natural,
  duplicateVehicles: natural,
});
const cursorRow = z.tuple([
  z.object({
    startCursor: z.string().min(1).max(NORTHWEST_MAX_CURSOR_BYTES),
    terminalCursor: z.string().min(1).max(NORTHWEST_MAX_CURSOR_BYTES),
  }),
]);
const sourceFacts = z.object({
  vin: z.string(),
  year: z.number().int(),
  make: z.string(),
  model: z.string(),
  locationCode: z.literal(NORTHWEST_YARD.code),
  stockNumber: z.string().nullable(),
  imageUrl: z.string().nullable(),
  availableDate: z.string().nullable(),
  detailsUrl: z.string().nullable(),
});

type SourceFacts = Omit<z.infer<typeof sourceFacts>, "locationCode"> & {
  locationCode: string;
};

function facts(row: SourceFacts) {
  return [
    row.vin,
    row.year,
    row.make,
    row.model,
    row.locationCode,
    row.stockNumber,
    row.imageUrl,
    row.availableDate,
    row.detailsUrl,
  ];
}

async function acceptedDay(day: string, url: string, authToken: string) {
  const from = Date.parse(day + "T00:00:00Z");
  if (
    !Number.isFinite(from) ||
    new Date(from).toISOString().slice(0, 10) !== day
  )
    throw new Error("Pass a UTC schedule day.");
  const client = createClient({ url, authToken });
  try {
    const accepted = await client.execute({
      sql: `SELECT r.id runId,s.id sourceRunId,r.schedule_key day,s.started_at startedAt,s.completed_at completedAt,
        r.commit_started_at commitStartedAt,r.inventory_published_at publishedAt,s.unique_vehicles accepted,
        s.pages_processed pages,s.vehicles_processed recordsProcessed,s.rejected_vehicles recordsRejected,
        s.duplicate_vehicles duplicateVehicles
        FROM ingestion_source_run s INDEXED BY ingestion_source_run_source_started_at_idx
        JOIN ingestion_run r ON r.id=s.run_id
        WHERE s.source='northwest' AND s.started_at>=? AND s.status='success'
          AND s.acceptance_status='accepted' AND r.inventory_published_at IS NOT NULL
        ORDER BY r.inventory_published_at DESC LIMIT 3`,
      args: [from - 7 * dayMs],
    });
    const [current, previous, earlier] = z
      .tuple([run, run])
      .rest(run)
      .parse(accepted.rows);
    if (
      current.day !== day ||
      previous.day === day ||
      previous.publishedAt >= current.startedAt ||
      previous.publishedAt === earlier?.publishedAt
    )
      throw new Error(
        "Choose the latest accepted Northwest day with one unambiguous predecessor.",
      );
    for (const row of [current, previous]) {
      if (row.sourceRunId !== row.runId + ":northwest")
        throw new Error("The accepted Northwest run identity is inconsistent.");
    }
    const cursors =
      "SELECT start_cursor startCursor,next_cursor terminalCursor FROM ingestion_source_run WHERE id=?";
    const batch = await client.batch(
      [
        { sql: cursors, args: [current.sourceRunId] },
        { sql: cursors, args: [previous.sourceRunId] },
        {
          sql: `SELECT vin,year,source_make make,source_model model,location_code locationCode,
        stock_number stockNumber,image_url imageUrl,available_date availableDate,details_url detailsUrl
        FROM vehicle WHERE source='northwest' AND missing_since_at IS NULL ORDER BY vin`,
          args: [],
        },
        {
          sql: `SELECT count(*) newer FROM ingestion_source_run s JOIN ingestion_run r ON r.id=s.run_id
        WHERE s.source='northwest' AND s.status='success' AND s.acceptance_status='accepted'
        AND r.inventory_published_at>?`,
          args: [current.publishedAt],
        },
      ],
      "read",
    );
    const [currentCursor] = cursorRow.parse(batch[0]?.rows);
    const [previousCursor] = cursorRow.parse(batch[1]?.rows);
    const membership = z.array(sourceFacts).parse(batch[2]?.rows);
    if (
      batch[3]?.rows[0]?.newer !== 0 ||
      membership.length !== current.accepted
    )
      throw new Error(
        "The Northwest production membership no longer matches the selected day.",
      );
    return { current, previous, currentCursor, previousCursor, membership };
  } finally {
    client.close();
  }
}

async function readSegments(token: string, runId: string) {
  const prefix = `ordinary-provider/v1/northwest/${runId}/`;
  const result = await list({ prefix, token, limit: 1600 });
  if (result.hasMore || result.blobs.length === 0)
    throw new Error(
      "Northwest winning ordinary receipts are absent or exceed the checkpoint limit.",
    );
  if (result.blobs.reduce((sum, row) => sum + row.size, 0) > 64 * 1024 * 1024)
    throw new Error(
      "Northwest compressed receipts exceed the local capture limit.",
    );
  const segments: { pathname: string; compressed: Uint8Array }[] = [];
  for (let offset = 0; offset < result.blobs.length; offset += 6) {
    const chunk = await Promise.all(
      result.blobs.slice(offset, offset + 6).map(async ({ pathname, size }) => {
        const object = await get(pathname, {
          token,
          access: "private",
          useCache: false,
          abortSignal: AbortSignal.timeout(20_000),
          headers: { "accept-encoding": "identity" },
        });
        if (
          object?.statusCode !== 200 ||
          object.blob.pathname !== pathname ||
          size <= 0 ||
          size > maxSegment ||
          object.blob.size !== size ||
          object.headers.has("content-range") ||
          (
            object.headers.get("content-encoding") ?? "identity"
          ).toLowerCase() !== "identity"
        ) {
          await object?.stream?.cancel();
          throw new Error(
            "A Northwest checkpoint archive is missing or incomplete.",
          );
        }
        const compressed = await boundedBody(new Response(object.stream), size);
        if (compressed?.byteLength !== size)
          throw new Error("Northwest compressed checkpoint length differs.");
        return { pathname, compressed };
      }),
    );
    segments.push(...chunk);
  }
  return segments;
}

export function northwestArchiveSnapshot(census: NorthwestCensus) {
  const snapshot = NorthwestSnapshot.fromNativeRecords(
    census.models.flatMap(({ page }) => page.records),
    NORTHWEST_LOCATION,
  );
  if (!snapshot.ok) throw new Error(snapshot.error.detail);
  return snapshot.value;
}

async function main() {
  const [day, output] = process.argv.slice(2);
  const { TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, BLOB_READ_WRITE_TOKEN } =
    process.env;
  if (
    !day ||
    !output ||
    !TURSO_DATABASE_URL ||
    !TURSO_AUTH_TOKEN ||
    !BLOB_READ_WRITE_TOKEN
  )
    throw new Error(
      "Pass a UTC day and new private output directory with project-scoped Turso and Blob access.",
    );
  const { current, previous, currentCursor, previousCursor, membership } =
    await acceptedDay(day, TURSO_DATABASE_URL, TURSO_AUTH_TOKEN);
  const terminal = NorthwestCursorSchema.parse(
    JSON.parse(currentCursor.terminalCursor),
  );
  const prior = NorthwestCursorSchema.parse(
    JSON.parse(previousCursor.terminalCursor),
  );
  if (
    terminal.phase !== "complete" ||
    !terminal.census ||
    prior.phase !== "complete" ||
    !prior.census
  )
    throw new Error(
      "Northwest needs complete accepted terminal and predecessor cursors.",
    );
  const { candidates, observedVins, accounting } = northwestArchiveSnapshot(
    terminal.census,
  );
  const ordered = [...candidates].sort((a, b) =>
    a.vin < b.vin ? -1 : a.vin > b.vin ? 1 : 0,
  );
  if (
    candidates.length !== current.accepted ||
    accounting.recordsProcessed !== current.recordsProcessed ||
    accounting.recordsRejected !== current.recordsRejected ||
    accounting.duplicateVehicles !== current.duplicateVehicles ||
    northwestHash(ordered.map(facts)) !== northwestHash(membership.map(facts))
  )
    throw new Error(
      "Northwest terminal claims differ from independently published VINs or source facts.",
    );

  const archive = compileOrdinaryProviderArchive(
    {
      source: "northwest",
      origin: NORTHWEST_ORIGIN,
      runId: current.runId,
      pages: current.pages,
      ...currentCursor,
    },
    await readSegments(BLOB_READ_WRITE_TOKEN, current.runId),
  );
  const acceptedVins = new Set(ordered.map(({ vin }) => vin));
  if (
    archive.checkpoints.at(-1)?.checkpoint.snapshotSha256 !==
    ordinaryProviderSnapshotDigest(
      candidates,
      observedVins.filter((vin) => !acceptedVins.has(vin)),
    )
  )
    throw new Error(
      "Northwest terminal rows differ from the winning checkpoint's sealed snapshot.",
    );

  const documents = archive.checkpoints.flatMap(({ attempts }) =>
    attempts.flatMap((attempt) => {
      if (!attempt.document) return [];
      if (
        !attempt.browser ||
        attempt.browser.mimeType !== "text/html" ||
        attempt.method !== "GET" ||
        attempt.status !== 200 ||
        attempt.receivedAt === null ||
        attempt.finishedAt === null
      )
        throw new Error(
          "A Northwest winning body has no complete physical browser witness.",
        );
      return [
        {
          url: attempt.target,
          browserRequestId: attempt.browser.requestId,
          sentAt: attempt.sentAt,
          receivedAt: attempt.receivedAt,
          finishedAt: attempt.finishedAt,
          method: attempt.method,
          status: attempt.status,
          mimeType: attempt.browser.mimeType,
          sha256: attempt.document.sha256,
          bytes: attempt.document.bytes,
          text: attempt.document.text,
        },
      ];
    }),
  );
  const priorSha = hash(previousCursor.terminalCursor);
  const manifest = JSON.stringify({
    source: "northwest",
    evidenceKind: "ordinary-browser-response",
    legacyRunId: current.runId,
    sourceRunId: current.sourceRunId,
    day,
    startedAt: current.startedAt,
    completedAt: current.completedAt,
    ordinaryClock: {
      commitStartedAt: current.commitStartedAt,
      publishedAt: current.publishedAt,
    },
    predecessor: {
      runId: previous.runId,
      sourceRunId: previous.sourceRunId,
      publishedAt: previous.publishedAt,
      accepted: previous.accepted,
      cursor: {
        sha256: priorSha,
        bytes: Buffer.byteLength(previousCursor.terminalCursor),
      },
    },
    requests: current.pages,
    accepted: current.accepted,
    recordsProcessed: accounting.recordsProcessed,
    recordsRejected: accounting.recordsRejected,
    duplicateVehicles: accounting.duplicateVehicles,
    inventorySha256: northwestHash(
      ordered.map((row) =>
        Object.fromEntries(
          Object.entries(row).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        ),
      ),
    ),
    modelsSha256: northwestHash(
      terminal.census.models.map(({ key, count, page }) => [
        key,
        count,
        page.hash,
      ]),
    ),
    documents: documents.map(({ text: _text, ...document }, ordinal) => ({
      ...document,
      ordinal,
    })),
  });
  await mkdir(output, { mode: 0o700 });
  const write = async (path: string, text: string) => {
    const file = join(output, path);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, text, { flag: "wx", mode: 0o600 });
  };
  for (const [ordinal, document] of documents.entries())
    await write(`document/${ordinal}/${document.sha256}`, document.text);
  await write("predecessor/" + priorSha, previousCursor.terminalCursor);
  await write("manifest.json", manifest);
  const release = {
    day,
    candidateRunId: randomUUID(),
    legacyRunId: current.runId,
    manifestSha256: hash(manifest),
  };
  await write("release.json", JSON.stringify(release));
  console.log(
    JSON.stringify({
      release,
      accepted: current.accepted,
      dispatches: 0,
      documents: documents.length,
    }),
  );
}

if (import.meta.main) await main();
