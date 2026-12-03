import { createClient } from "@libsql/client/web";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { z } from "zod/v4";
import { isDurableSourceCursorTerminal } from "../../src/server/ingestion/durable-source";
import {
  compileOrdinaryProviderArchive,
  ordinaryProviderDigest,
} from "../../src/server/ingestion/ordinary-provider-archive";

const [source, runId, archiveRoot, output] = z
  .tuple([
    z.enum(["joliet", "pickers", "pipes", "uwrench"]),
    z.uuid(),
    z.string().min(1),
    z.string().min(1),
  ])
  .parse(process.argv.slice(2));

const clock = z.number().int().positive().safe();
const count = z.number().int().nonnegative().safe();
const runSchema = z.object({
  sourceRunId: z.literal(`${runId}:${source}`),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startedAt: clock,
  sourceStartedAt: clock,
  completedAt: clock,
  commitStartedAt: clock,
  publishedAt: clock,
  accepted: count,
  processed: count,
  rejected: count,
  duplicates: count,
  pages: count.min(1).max(8_000),
  startCursor: z.string().min(1),
  terminalCursor: z.string().min(1),
});

const client = createClient({
  url: z.string().min(1).parse(process.env.TURSO_DATABASE_URL),
  authToken: z.string().min(1).parse(process.env.TURSO_AUTH_TOKEN),
});

try {
  const { rows } = await client.execute({
    sql: `select s.id as sourceRunId, r.schedule_key as day,
      r.started_at as startedAt, s.started_at as sourceStartedAt,
      s.completed_at as completedAt, coalesce(r.commit_started_at,r.started_at) as commitStartedAt,
      r.inventory_published_at as publishedAt, s.unique_vehicles as accepted,
      s.vehicles_processed as processed, s.rejected_vehicles as rejected,
      s.duplicate_vehicles as duplicates, s.pages_processed as pages,
      s.start_cursor as startCursor, s.next_cursor as terminalCursor
      from ingestion_source_run s join ingestion_run r on s.run_id=r.id
      where r.id=? and r.source=? and s.source=? and s.status='success'
        and s.acceptance_status='accepted' and r.inventory_outcome in ('published','published_degraded')`,
    args: [runId, source, source],
  });
  const [run] = z.tuple([runSchema]).parse(rows);

  const folder = resolve(archiveRoot, "ordinary-provider", "v1", source, runId);
  const segments = [];
  let compressedBytes = 0;
  for (const entry of await readdir(folder, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isDirectory()) continue;
    if (!entry.isFile() || !entry.name.endsWith(".json.gz"))
      throw new Error(
        "VinPlus public receipt directory contains a non-segment entry.",
      );
    const file = join(entry.parentPath, entry.name);
    compressedBytes += (await stat(file)).size;
    if (compressedBytes > 256 * 1024 * 1024 || segments.length >= 2_000)
      throw new Error(
        "VinPlus public receipt directory exceeds the archive bound.",
      );
    segments.push({
      pathname: relative(resolve(archiveRoot), file),
      compressed: await readFile(file),
    });
  }

  const evidence = compileOrdinaryProviderArchive(
    { ...run, source, origin: "vinplus-public", runId },
    segments,
  );
  const terminal = evidence.checkpoints.at(-1)?.checkpoint;
  const responses = evidence.checkpoints.flatMap(({ attempts }) =>
    attempts.flatMap((attempt) =>
      attempt.document
        ? [
            {
              ...attempt,
              document: attempt.document,
            },
          ]
        : [],
    ),
  );
  const {
    day,
    startedAt,
    sourceStartedAt,
    completedAt,
    commitStartedAt,
    publishedAt,
  } = run;
  const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  if (
    !terminal ||
    !isDurableSourceCursorTerminal(source, run.terminalCursor) ||
    date(startedAt) !== day ||
    startedAt > sourceStartedAt ||
    sourceStartedAt > completedAt ||
    startedAt > commitStartedAt ||
    publishedAt < Math.max(completedAt, commitStartedAt) ||
    run.accepted + run.rejected + run.duplicates !== run.processed ||
    responses.some(
      ({ sentAt, finishedAt, status }) =>
        status !== 200 ||
        finishedAt === null ||
        sentAt < sourceStartedAt ||
        finishedAt > completedAt ||
        date(finishedAt) !== day,
    )
  ) {
    throw new Error(
      "VinPlus public response receipts do not match the accepted source run, clocks and accounting.",
    );
  }

  const bodyDir = join(output, "bodies");
  await mkdir(output, { mode: 0o700 });
  await mkdir(bodyDir, { mode: 0o700 });
  const bodies = new Map(
    responses.map(({ document }) => [document.sha256, document.text]),
  );
  for (const [hash, body] of bodies)
    await writeFile(join(bodyDir, hash), body, { flag: "wx", mode: 0o600 });
  const manifest = JSON.stringify({
    version: 1,
    source,
    day,
    runId,
    startedAt,
    sourceStartedAt,
    completedAt,
    ordinaryClock: { commitStartedAt, publishedAt },
    winningCheckpoint: {
      startSha256: ordinaryProviderDigest(run.startCursor),
      terminalSha256: terminal.afterSha256,
      snapshotSha256: terminal.snapshotSha256,
    },
    checkpoints: evidence.checkpoints.map(({ checkpoint, attempts }) => ({
      ...checkpoint,
      documents: attempts.filter(({ document }) => document !== null).length,
    })),
    expected: {
      pages: run.pages,
      accepted: run.accepted,
      processed: run.processed,
      rejected: run.rejected,
      duplicates: run.duplicates,
    },
    responses: responses.map(
      ({
        target,
        method,
        requestSha256,
        status,
        sentAt,
        receivedAt,
        finishedAt,
        document,
      }) => ({
        target,
        method,
        requestSha256,
        status,
        sentAt,
        receivedAt,
        finishedAt,
        bytes: document.bytes,
        sha256: document.sha256,
      }),
    ),
  });
  const sha256 = ordinaryProviderDigest(manifest);
  await writeFile(join(output, sha256 + ".json"), manifest, {
    flag: "wx",
    mode: 0o600,
  });
  console.log(
    JSON.stringify({ source, day, runId, sha256, responses: responses.length }),
  );
} finally {
  client.close();
}
