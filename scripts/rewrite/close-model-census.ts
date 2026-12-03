import { createClient } from "@libsql/client/web";
import { readdir, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod/v4";
import { AviationCursorSchema } from "../../src/server/ingestion/aviation-cursor";
import { AVIATION_ORIGIN } from "../../src/server/ingestion/aviation-yard-metadata";
import {
  JimsimportCursor,
  jimsimportRequiredDonors,
} from "../../src/server/ingestion/jimsimport-cursor";
import { JIMSIMPORT_ORIGIN } from "../../src/server/ingestion/jimsimport-yard-metadata";
import { ScottsCursorSchema } from "../../src/server/ingestion/scotts-cursor";
import { SCOTTS_ORIGIN } from "../../src/server/ingestion/scotts-yard-metadata";
import {
  compileOrdinaryProviderArchive,
  ordinaryProviderDigest as hash,
} from "../../src/server/ingestion/ordinary-provider-archive";
import type { ModelCensus } from "../../src/server/ingestion/model-census";

const [source, runId, local, out] = z
  .tuple([
    z.enum(["aviation", "scotts", "jimsimport"]),
    z.uuidv4(),
    z.string().min(1),
    z.string().min(1),
  ])
  .parse(process.argv.slice(2));

const sources = {
  aviation: { origin: AVIATION_ORIGIN, pages: 650 },
  scotts: { origin: SCOTTS_ORIGIN, pages: 600 },
  jimsimport: { origin: JIMSIMPORT_ORIGIN, pages: 1024 },
} as const;
const count = z.int().nonnegative();
const clock = z.int().positive().max(8_640_000_000_000_000);
const row = z
  .object({
    runId: z.uuidv4(),
    sourceRunId: z.string(),
    startedAt: clock,
    completedAt: clock,
    commitStartedAt: clock.nullable(),
    publishedAt: clock,
    pages: count.min(1).max(sources[source].pages),
    accepted: count.min(1),
    processed: count.min(1),
    rejected: count,
    duplicates: count,
    startCursor: z.string().min(1),
    terminalCursor: z.string().min(1),
  })
  .refine((value) => value.sourceRunId === `${value.runId}:${source}`);

function compact<Page extends { records: readonly object[] }>(
  census: ModelCensus<Page>,
  identity: (page: Page) => string,
) {
  return {
    contract: census.contract,
    day: census.day,
    fingerprint: hash(
      JSON.stringify(
        census.models.map(({ key, count, page }) => [
          key,
          count,
          hash(JSON.stringify(page)),
        ]),
      ),
    ),
    models: census.models.map(
      ({
        key,
        count,
        expected,
        ceiling,
        recheck,
        confirmed,
        surplusConfirmed,
        page,
      }) => ({
        key,
        count,
        expected,
        ceiling,
        recheck,
        confirmed,
        surplusConfirmed,
        cards: page.records.length,
        identity: identity(page),
      }),
    ),
  };
}

function terminal(value: string) {
  switch (source) {
    case "aviation": {
      const parsed = AviationCursorSchema.parse(JSON.parse(value));
      if (parsed.phase !== "complete" || !parsed.census) break;
      return compact(parsed.census, (page) => page.hash);
    }
    case "scotts": {
      const parsed = ScottsCursorSchema.parse(JSON.parse(value));
      if (parsed.phase !== "complete" || !parsed.census) break;
      return compact(parsed.census, (page) => page.hash);
    }
    case "jimsimport": {
      const parsed = JimsimportCursor.parse(JSON.parse(value));
      if (parsed.phase !== "complete" || !parsed.census) break;
      return compact(parsed.census, jimsimportRequiredDonors);
    }
  }
  throw Error("The published ledger has no compatible terminal model census.");
}

const client = createClient({
  url: z.string().min(1).parse(process.env.TURSO_DATABASE_URL),
  authToken: z.string().min(1).parse(process.env.TURSO_AUTH_TOKEN),
});

const ledger = `
  SELECT r.id AS runId, s.id AS sourceRunId, r.started_at AS startedAt, s.completed_at AS completedAt,
    r.commit_started_at AS commitStartedAt, r.inventory_published_at AS publishedAt,
    s.pages_processed AS pages, s.unique_vehicles AS accepted, s.vehicles_processed AS processed,
    s.rejected_vehicles AS rejected, s.duplicate_vehicles AS duplicates,
    s.start_cursor AS startCursor, s.next_cursor AS terminalCursor
  FROM ingestion_source_run s JOIN ingestion_run r ON r.id=s.run_id
  WHERE s.source=? AND s.status='success' AND s.acceptance_status='accepted'
    AND r.inventory_outcome IN ('published','published_degraded')
`;

try {
  const [run] = z.tuple([row]).parse(
    (
      await client.execute({
        sql: ledger + " AND r.id=?",
        args: [source, runId],
      })
    ).rows,
  );
  const [previous] = z.tuple([row]).parse(
    (
      await client.execute({
        sql:
          ledger +
          " AND r.inventory_published_at<? ORDER BY r.inventory_published_at DESC LIMIT 1",
        args: [source, run.startedAt],
      })
    ).rows,
  );

  const previousModels = terminal(previous.terminalCursor);
  const acceptedModels = terminal(run.terminalCursor);
  const day = new Date(run.startedAt).toISOString().slice(0, 10);
  const commitStartedAt = run.commitStartedAt ?? run.startedAt;
  if (
    acceptedModels.day !== Math.floor(run.startedAt / 86_400_000) ||
    previousModels.day > acceptedModels.day ||
    previousModels.contract !== acceptedModels.contract ||
    run.accepted + run.rejected + run.duplicates !== run.processed ||
    run.startedAt > run.completedAt ||
    run.completedAt > run.publishedAt ||
    commitStartedAt < run.startedAt ||
    commitStartedAt > run.publishedAt
  )
    throw Error(
      "Published ordinary model census differs from its prior contract, counts or clocks.",
    );

  const prefix = `ordinary-provider/v1/${source}/${runId}/`;
  const names = await readdir(local, { recursive: true });
  const files = names.filter((name) =>
    /^\d+-\d+\/[a-f0-9]{64}-[a-f0-9-]{36}\.json\.gz$/.test(name),
  );
  if (!files.length || files.length > sources[source].pages)
    throw Error(
      "Expected the original bounded private receipt keys for the accepted run.",
    );

  const segments = [];
  let total = 0;
  for (const file of files) {
    const path = resolve(local, file);
    const size = (await stat(path)).size;
    total += size;
    if (size > 25 * 1024 * 1024 || total > 256 * 1024 * 1024)
      throw Error(
        "Private model census receipts exceed the archive size limit.",
      );
    segments.push({
      pathname: prefix + file,
      compressed: await readFile(path),
    });
  }

  const closed = compileOrdinaryProviderArchive(
    {
      source,
      runId,
      origin: sources[source].origin,
      pages: run.pages,
      startCursor: run.startCursor,
      terminalCursor: run.terminalCursor,
    },
    segments,
  );
  const last = closed.checkpoints.at(-1);
  if (!last) throw Error("No winning model census checkpoint was retained.");

  const releasePrefix = `archive/${source}/${day}/${runId}/`;
  const documents = [];
  const attempts = [];
  let bodyBytes = 0;
  for (const chunk of closed.checkpoints) {
    for (const attempt of chunk.attempts) {
      const {
        sentAt,
        receivedAt,
        finishedAt,
        document,
        status,
        method,
        requestSha256,
        target,
      } = attempt;
      if (
        method !== "GET" ||
        requestSha256 !== hash("") ||
        sentAt < run.startedAt ||
        sentAt > run.completedAt ||
        (finishedAt !== null && finishedAt > run.completedAt)
      )
        throw Error(
          "Physical attempt differs from the ordinary model census request scope.",
        );
      attempts.push({
        url: target,
        sentAt,
        receivedAt,
        finishedAt,
        status,
        bodySha256: document?.sha256 ?? null,
      });
      if (!document) continue;
      if (status !== 200 || receivedAt === null || finishedAt === null)
        throw Error(
          "A retained parser body lacks a complete ordinary HTTP 200 witness.",
        );
      bodyBytes += document.bytes;
      if (bodyBytes > 512 * 1024 * 1024)
        throw Error(
          "Winning ordinary model census exceeds its bounded raw body total.",
        );

      await Bun.write(
        resolve(out, releasePrefix + "document/" + document.sha256),
        document.text,
        { createPath: true },
      );
      documents.push({
        url: target,
        sentAt,
        receivedAt,
        finishedAt,
        bytes: document.bytes,
        sha256: document.sha256,
      });
    }
  }
  if (documents.length !== run.pages)
    throw Error("Winning model census has missing original responses.");

  const manifest = Buffer.from(
    JSON.stringify({
      source,
      day,
      legacyRunId: runId,
      sourceRunId: run.sourceRunId,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      ordinaryClock: { commitStartedAt, publishedAt: run.publishedAt },
      predecessor: {
        runId: previous.runId,
        sourceRunId: previous.sourceRunId,
        publishedAt: previous.publishedAt,
        accepted: previous.accepted,
      },
      previous: { day: previousModels.day, models: previousModels.models },
      modelSha256: acceptedModels.fingerprint,
      membershipSha256: last.checkpoint.snapshotSha256,
      accepted: run.accepted,
      processed: run.processed,
      rejected: run.rejected,
      duplicates: run.duplicates,
      documents,
      attempts,
    }),
  );
  const manifestSha256 = hash(manifest);
  const manifestKey = releasePrefix + "manifest/" + manifestSha256;
  await Bun.write(resolve(out, manifestKey), manifest, { createPath: true });
  console.log(
    JSON.stringify({
      source,
      day,
      legacyRunId: runId,
      manifestSha256,
      manifestKey,
      documents: documents.length,
      bodyBytes,
    }),
  );
} finally {
  client.close();
}
