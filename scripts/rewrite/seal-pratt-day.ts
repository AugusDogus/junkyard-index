import { createClient, type Client } from "@libsql/client/web";
import { get, list } from "@vercel/blob";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod/v4";
import {
  compileOrdinaryProviderArchive,
  ordinaryProviderDigest as sha256,
} from "../../src/server/ingestion/ordinary-provider-archive";
import { PRATT_CONTRACT } from "../../src/server/ingestion/pratt-configuration";
import {
  PrattCursor,
  PRATT_MAX_REQUESTS,
  PRATT_MAX_TOTAL_BYTES,
} from "../../src/server/ingestion/pratt-cursor";
import { PRATT_MAX_BODY_BYTES } from "../../src/server/ingestion/pratt-client";
import { PRATT_ORIGIN } from "../../src/server/ingestion/pratt-html";

const count = z.number().int().nonnegative().safe();
const positive = count.min(1);
const run = z.object({
  runId: z.uuid(),
  sourceRunId: z.string().min(1),
  startedAt: positive,
  completedAt: positive,
  commitStartedAt: positive,
  publishedAt: positive,
  publicationSequence: positive,
  accepted: positive,
  pages: positive.max(PRATT_MAX_REQUESTS),
  recordsProcessed: positive,
  recordsRejected: count,
  duplicateVehicles: count,
  startCursor: z.string(),
  terminalCursor: z.string(),
});

const oracle = z.object({
  current: run,
  previous: run.pick({
    runId: true,
    sourceRunId: true,
    publishedAt: true,
    accepted: true,
  }),
  latest: positive,
  committing: z.literal(0),
  vins: z.array(z.string().min(1)).max(10_000),
});

export async function readPrattOracle(day: string, database: Client) {
  // The source receipt, latest publication and Hoxie inventory must share a
  // SQLite snapshot. A subsequent run could already have changed the VINs.
  // The predecessor sort can strip its JSON subtype. Restore it before nesting.
  const rows = await database.execute({
    sql: `WITH wins AS MATERIALIZED (
      SELECT r.id runId,s.id sourceRunId,s.started_at startedAt,s.completed_at completedAt,
        r.commit_started_at commitStartedAt,r.inventory_published_at publishedAt,
        r.publication_sequence publicationSequence,s.unique_vehicles accepted,
        s.pages_processed pages,s.vehicles_processed recordsProcessed,
        s.rejected_vehicles recordsRejected,s.duplicate_vehicles duplicateVehicles,
        s.start_cursor startCursor,s.next_cursor terminalCursor,r.schedule_key day
      FROM ingestion_source_run s JOIN ingestion_run r ON r.id=s.run_id
      WHERE s.source='pratt' AND s.status='success' AND s.acceptance_status='accepted'
        AND r.inventory_published_at IS NOT NULL AND r.publication_sequence IS NOT NULL
    ), winner AS (SELECT * FROM wins WHERE day=? ORDER BY publicationSequence DESC LIMIT 1)
    SELECT json_object(
      'current', (SELECT json_object('runId',runId,'sourceRunId',sourceRunId,'startedAt',startedAt,
        'completedAt',completedAt,'commitStartedAt',commitStartedAt,'publishedAt',publishedAt,
        'publicationSequence',publicationSequence,'accepted',accepted,'pages',pages,'recordsProcessed',recordsProcessed,
        'recordsRejected',recordsRejected,'duplicateVehicles',duplicateVehicles,
        'startCursor',startCursor,'terminalCursor',terminalCursor) FROM winner),
      'previous',json((SELECT json_object('runId',runId,'sourceRunId',sourceRunId,'publishedAt',publishedAt,'accepted',accepted)
        FROM wins WHERE publicationSequence<(SELECT publicationSequence FROM winner) ORDER BY publicationSequence DESC LIMIT 1)),
      'latest',(SELECT max(publicationSequence) FROM wins),
      'committing',(SELECT count(*) FROM ingestion_run
        WHERE active_slot=1 AND commit_started_at IS NOT NULL AND inventory_published_at IS NULL),
      'vins',(SELECT json_group_array(vin) FROM (SELECT vin FROM vehicle
        WHERE source='pratt' AND location_code='hoxie' AND missing_since_at IS NULL ORDER BY vin COLLATE BINARY))
    ) AS evidence`,
    args: [day],
  });

  return oracle.parse(JSON.parse(z.string().parse(rows.rows[0]?.evidence)));
}

async function listSegments(runId: string, token: string) {
  const prefix = `ordinary-provider/v1/pratt/${runId}/`;
  let cursor: string | undefined;
  let total = 0;
  const segments: Parameters<
    typeof compileOrdinaryProviderArchive
  >[1][number][] = [];

  do {
    const page = await list({ prefix, limit: 100, cursor, token });

    for (const row of page.blobs) {
      total += row.size;

      if (
        total > PRATT_MAX_TOTAL_BYTES ||
        segments.length >= PRATT_MAX_REQUESTS
      )
        throw new Error(
          "Private Pratt archive exceeds the source size or segment limit.",
        );

      const body = await get(row.pathname, {
        token,
        access: "private",
        useCache: false,
        abortSignal: AbortSignal.timeout(30_000),
      });

      if (
        body?.statusCode !== 200 ||
        body.blob.size !== row.size ||
        body.blob.pathname !== row.pathname
      )
        throw new Error(
          "A listed Pratt checkpoint body was missing or changed.",
        );

      const compressed = new Uint8Array(
        await new Response(body.stream).arrayBuffer(),
      );

      if (compressed.length !== row.size)
        throw new Error("A Pratt checkpoint body was truncated.");

      segments.push({ pathname: row.pathname, compressed });
    }

    if (page.hasMore && (!page.cursor || cursor === page.cursor))
      throw new Error("Pratt archive listing did not advance.");

    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);

  return segments;
}

async function main() {
  const [day, output] = process.argv.slice(2);
  const start = Date.parse(day + "T00:00:00Z");

  if (
    !day ||
    !output ||
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    !Number.isFinite(start) ||
    new Date(start).toISOString().slice(0, 10) !== day ||
    start + 86_400_000 > Date.now()
  )
    throw new Error(
      "Pass a closed UTC schedule day and a new private Pratt export directory.",
    );

  const { TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, BLOB_READ_WRITE_TOKEN } =
    process.env;
  if (!TURSO_DATABASE_URL || !TURSO_AUTH_TOKEN || !BLOB_READ_WRITE_TOKEN)
    throw new Error(
      "Load the project-scoped read credentials for Turso and private Vercel Blob.",
    );

  const { current, previous, latest, vins } = await readPrattOracle(
    day,
    createClient({ url: TURSO_DATABASE_URL, authToken: TURSO_AUTH_TOKEN }),
  );
  const cursor = PrattCursor.parse(
    JSON.parse(current.terminalCursor),
    PRATT_CONTRACT,
  );

  if (
    !cursor.ok ||
    cursor.value.phase !== "complete" ||
    current.publicationSequence !== latest ||
    current.sourceRunId !== current.runId + ":pratt" ||
    previous.sourceRunId !== previous.runId + ":pratt" ||
    previous.publishedAt >= current.startedAt ||
    current.startedAt < start ||
    current.startedAt >= start + 86_400_000 ||
    current.startedAt > current.completedAt ||
    current.completedAt > current.commitStartedAt ||
    current.commitStartedAt > current.publishedAt ||
    current.pages !== cursor.value.requests ||
    new Set(vins).size !== vins.length ||
    vins.length !== current.accepted ||
    current.recordsProcessed !==
      current.accepted + current.recordsRejected + current.duplicateVehicles
  )
    throw new Error(
      "Pratt winning source receipt, terminal cursor and Hoxie VINs do not agree.",
    );

  const { documents: selected, checkpoints } = compileOrdinaryProviderArchive(
    {
      source: "pratt",
      origin: PRATT_ORIGIN,
      runId: current.runId,
      startCursor: current.startCursor,
      terminalCursor: current.terminalCursor,
      pages: current.pages,
    },
    await listSegments(current.runId, BLOB_READ_WRITE_TOKEN),
  );

  if (
    checkpoints.some(({ attempts }) =>
      attempts.some(
        (attempt) =>
          attempt.sentAt < current.startedAt ||
          attempt.sentAt > current.completedAt ||
          (attempt.finishedAt ?? attempt.sentAt) > current.completedAt ||
          attempt.method !== "GET" ||
          attempt.requestSha256 !== sha256("") ||
          (attempt.document !== null && attempt.status !== 200),
      ),
    )
  )
    throw new Error(
      "Archived Pratt requests fall outside the accepted run or native GET contract.",
    );

  const documents = selected.map(({ target, document }) => ({
    url: target,
    sha256: sha256(document),
    bytes: Buffer.byteLength(document),
  }));
  const bytes = documents.reduce((n, row) => n + row.bytes, 0);

  if (
    bytes !== cursor.value.bytes ||
    documents.length !== current.pages ||
    new Set(documents.map((d) => d.url)).size !== documents.length ||
    documents.some((doc) => doc.bytes < 1 || doc.bytes > PRATT_MAX_BODY_BYTES)
  )
    throw new Error(
      "Accepted Pratt cursor and the archived document roster disagree.",
    );

  const terminal = checkpoints.at(-1);

  if (!terminal)
    throw new Error(
      "Pratt archive did not supply a winning terminal checkpoint.",
    );

  const candidateRunId = randomUUID();
  const legacyRunId = current.runId;
  const manifest = {
    source: "pratt",
    legacyRunId,
    sourceRunId: current.sourceRunId,
    candidateRunId,
    day,
    startedAt: current.startedAt,
    completedAt: current.completedAt,
    ordinaryClock: {
      commitStartedAt: current.commitStartedAt,
      publishedAt: current.publishedAt,
    },
    previous,
    publicationSequence: current.publicationSequence,
    cursorSha256: sha256(current.terminalCursor),
    ordinarySnapshotSha256: terminal.checkpoint.snapshotSha256,
    documentsSha256: sha256(
      JSON.stringify(
        documents.map(({ url, sha256, bytes }) => [url, sha256, bytes]),
      ),
    ),
    requests: current.pages,
    bytes,
    accepted: current.accepted,
    recordsProcessed: current.recordsProcessed,
    recordsRejected: current.recordsRejected,
    duplicateVehicles: current.duplicateVehicles,
    activeVinSha256: sha256(JSON.stringify(vins)),
    documents,
  };

  // Use the same immutable relative paths as the private native publisher.
  process.umask(0o077);
  await mkdir(output, { mode: 0o700 });
  const root = join(output, "archive", "pratt", day, legacyRunId);
  for (const [index, evidence] of documents.entries()) {
    const original = selected[index];
    if (!original)
      throw new Error("Missing Pratt body while writing the private export.");
    const filename = join(
      root,
      "document",
      sha256(evidence.url),
      evidence.sha256,
    );
    await mkdir(dirname(filename), { recursive: true, mode: 0o700 });
    await writeFile(filename, original.document, { flag: "wx", mode: 0o600 });
  }

  const raw = JSON.stringify(manifest);
  const manifestSha256 = sha256(raw);
  await mkdir(join(root, "manifest"), { mode: 0o700 });
  await writeFile(join(root, "manifest", manifestSha256), raw, {
    flag: "wx",
    mode: 0o600,
  });
  const release = { day, candidateRunId, legacyRunId, manifestSha256 };
  await writeFile(
    join(output, "release.json"),
    JSON.stringify(release) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  console.log(
    JSON.stringify({
      ...release,
      accepted: current.accepted,
      documents: documents.length,
      bytes,
    }),
  );
}

if (import.meta.main) {
  await main().catch((error) => {
    console.error(
      error instanceof Error
        ? error.message
        : "Pratt day evidence could not be sealed.",
    );
    process.exitCode = 1;
  });
}
