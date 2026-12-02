import { createClient } from "@libsql/client/web";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod/v4";
import { ARMY_INVENTORY_URL } from "../../src/server/ingestion/army-yard-metadata";
import {
  compileOrdinaryProviderArchive,
  ordinaryProviderDigest,
} from "../../src/server/ingestion/ordinary-provider-archive";
import { PARTSGALORE_INVENTORY_URL } from "../../src/server/ingestion/partsgalore-client";

const args = z
  .tuple([
    z.enum(["partsgalore", "army"]),
    z.uuid(),
    z.string().min(1),
    z.string().min(1),
    z.string().min(1),
  ])
  .parse(process.argv.slice(2));
const [source, legacyRunId, blobPath, archiveFile, output] = args;
const url =
  source === "partsgalore" ? PARTSGALORE_INVENTORY_URL : ARMY_INVENTORY_URL;
const clock = z.number().int().positive().safe();
const counts = z.number().int().nonnegative().safe();

const runShape = z.object({
  sourceRunId: z.literal(`${legacyRunId}:${source}`),
  startedAt: clock,
  sourceStartedAt: clock,
  completedAt: clock,
  commitStartedAt: clock.nullable(),
  publishedAt: clock,
  accepted: counts,
  processed: counts,
  rejected: counts,
  duplicates: counts,
  startCursor: z.string().min(1),
  terminalCursor: z.string().min(1),
});

const client = createClient({
  url: z.string().min(1).parse(process.env.TURSO_DATABASE_URL),
  authToken: z.string().min(1).parse(process.env.TURSO_AUTH_TOKEN),
});

try {
  const { rows } = await client.execute({
    sql: `select s.id as sourceRunId, r.started_at as startedAt,
      s.started_at as sourceStartedAt, s.completed_at as completedAt,
      r.commit_started_at as commitStartedAt, r.inventory_published_at as publishedAt,
      s.unique_vehicles as accepted, s.vehicles_processed as processed, s.rejected_vehicles as rejected,
      s.duplicate_vehicles as duplicates, s.start_cursor as startCursor, s.next_cursor as terminalCursor
      from ingestion_source_run s join ingestion_run r on s.run_id=r.id
      where r.id=? and s.source=? and s.status='success' and s.acceptance_status='accepted'
        and s.pages_processed=1 and r.inventory_outcome in ('published','published_degraded')`,
    args: [legacyRunId, source],
  });
  const [run] = z.tuple([runShape]).parse(rows);
  const previous = await client.execute({
    sql: `select r.id as runId, s.id as sourceRunId, r.inventory_published_at as publishedAt,
      s.unique_vehicles as accepted from ingestion_source_run s join ingestion_run r on s.run_id=r.id
      where s.source=? and s.status='success' and s.acceptance_status='accepted' and s.pages_processed=1
        and r.inventory_outcome in ('published','published_degraded') and r.inventory_published_at<?
      order by r.inventory_published_at desc limit 1`,
    args: [source, run.startedAt],
  });
  const [predecessor] = z
    .tuple([
      z
        .object({
          runId: z.uuid(),
          sourceRunId: z.string(),
          publishedAt: clock,
          accepted: counts,
        })
        .refine(
          ({ runId, sourceRunId }) => sourceRunId === `${runId}:${source}`,
          {
            message:
              "The predecessor source run does not match its parent and source.",
          },
        ),
    ])
    .parse(previous.rows);
  if ((await stat(archiveFile)).size > 8 * 1024 * 1024)
    throw new Error("The private single-catalog archive exceeds 8 MiB.");

  const evidence = compileOrdinaryProviderArchive(
    {
      source,
      runId: legacyRunId,
      origin: new URL(url).origin,
      pages: 1,
      startCursor: run.startCursor,
      terminalCursor: run.terminalCursor,
    },
    [{ pathname: blobPath, compressed: await readFile(archiveFile) }],
  );
  const [checkpoint] = evidence.checkpoints;
  const [attempt] = checkpoint?.attempts ?? [];
  const {
    startedAt,
    sourceStartedAt,
    completedAt,
    commitStartedAt,
    publishedAt,
  } = run;
  const commit = commitStartedAt ?? startedAt;
  const day = new Date(startedAt).toISOString().slice(0, 10);

  if (
    !checkpoint ||
    evidence.checkpoints.length !== 1 ||
    checkpoint.attempts.length !== 1 ||
    !attempt?.document ||
    attempt.target !== url ||
    attempt.method !== "GET" ||
    attempt.requestSha256 !== ordinaryProviderDigest("") ||
    attempt.status !== 200 ||
    attempt.receivedAt === null ||
    attempt.finishedAt === null ||
    attempt.sentAt < sourceStartedAt ||
    new Date(attempt.finishedAt).toISOString().slice(0, 10) !== day ||
    attempt.finishedAt > completedAt ||
    completedAt > publishedAt ||
    startedAt > sourceStartedAt ||
    commit < startedAt ||
    publishedAt < commit ||
    run.accepted + run.rejected + run.duplicates !== run.processed
  )
    throw new Error(
      "The complete accepted run must bind exactly one ordinary GET and its winning parser bytes.",
    );

  const { text, bytes, sha256 } = attempt.document;
  const manifest = Buffer.from(
    JSON.stringify({
      source,
      day,
      legacyRunId,
      sourceRunId: run.sourceRunId,
      startedAt,
      completedAt,
      ordinaryClock: { commitStartedAt: commit, publishedAt },
      predecessor,
      document: {
        url,
        status: 200,
        sentAt: attempt.sentAt,
        receivedAt: attempt.receivedAt,
        finishedAt: attempt.finishedAt,
        bytes,
        sha256,
      },
      accepted: run.accepted,
      processed: run.processed,
      rejected: run.rejected,
      duplicates: run.duplicates,
      snapshotSha256: checkpoint.checkpoint.snapshotSha256,
    }),
  );
  const manifestSha256 = ordinaryProviderDigest(manifest);
  const manifestKey = `archive/${source}/${day}/${legacyRunId}/manifest/${manifestSha256}`;
  const documentKey = `archive/${source}/${day}/${legacyRunId}/document/${sha256}`;
  await Bun.write(resolve(output, manifestKey), manifest, { createPath: true });
  await Bun.write(resolve(output, documentKey), text, { createPath: true });
  console.log(
    JSON.stringify({
      source,
      day,
      legacyRunId,
      manifestSha256,
      manifestKey,
      documentKey,
    }),
  );
} finally {
  client.close();
}
