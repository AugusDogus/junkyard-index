import { createClient } from "@libsql/client/web";
import { readdir, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { z } from "zod/v4";
import {
  BYOT_MAX_RUN_MS,
  BYOT_RETIRED_QUERY_MAX_AGE_MS,
  BYOT_RUN_REQUESTS,
  ByotCursor,
  byotRequestsSent,
} from "../../src/server/ingestion/byot-cursor";
import { BYOT_ORIGIN } from "../../src/server/ingestion/byot-directory";
import { IPULLUPULL_ORIGIN } from "../../src/server/ingestion/ipullupull-controls";
import {
  compileOrdinaryProviderArchive,
  ordinaryProviderDigest as hash,
  ordinaryProviderLimits,
} from "../../src/server/ingestion/ordinary-provider-archive";

const [source, runId, input, output] = z
  .tuple([
    z.enum(["byot", "ipullupull"]),
    z.uuidv4(),
    z.string().min(1),
    z.string().min(1),
  ])
  .parse(process.argv.slice(2));

const int = z.int().nonnegative();
const clock = int.positive().max(8_640_000_000_000_000);
const runRow = z
  .object({
    runId: z.uuidv4(),
    sourceRunId: z.string(),
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    startedAt: clock,
    completedAt: clock,
    commitStartedAt: clock.nullable(),
    publishedAt: clock.nullable(),
    pages: int.positive(),
    processed: int,
    accepted: int,
    rejected: int,
    duplicates: int,
    from: z.string().min(1),
    to: z.string().min(1),
  })
  .refine(
    (run) =>
      run.sourceRunId === `${run.runId}:${source}` &&
      run.completedAt >= run.startedAt,
  );

type Run = z.infer<typeof runRow>;

const client = createClient({
  url: z.string().min(1).parse(process.env.TURSO_DATABASE_URL),
  authToken: z.string().min(1).parse(process.env.TURSO_AUTH_TOKEN),
});

const lookup = `SELECT r.id AS runId,s.id AS sourceRunId,r.schedule_key AS day,
  s.started_at AS startedAt,coalesce(s.completed_at,r.completed_at) AS completedAt,
  r.commit_started_at AS commitStartedAt,r.inventory_published_at AS publishedAt,
  s.pages_processed AS pages,s.vehicles_processed AS processed,s.unique_vehicles AS accepted,
  s.rejected_vehicles AS rejected,s.duplicate_vehicles AS duplicates,
  s.start_cursor AS "from",s.next_cursor AS "to"
  FROM ingestion_source_run s JOIN ingestion_run r ON r.id=s.run_id WHERE s.source=?`;

const accepted = ` AND s.status='success' AND s.acceptance_status='accepted'
  AND r.inventory_outcome IN ('published','published_degraded')`;

const decode = (value: string) => {
  const parsed = ByotCursor.fromWire(value);
  if (!parsed.ok) throw Error(parsed.error.message);
  return parsed.value;
};

function byotProof(run: Run, prior: Run, earlier: readonly Run[]) {
  const terminal = decode(run.to);
  const previous = decode(prior.to);
  if (
    terminal.phase !== "complete" ||
    previous.phase !== "complete" ||
    prior.publishedAt === null ||
    terminal.completedAt <= prior.publishedAt ||
    run.completedAt - terminal.completedAt > BYOT_MAX_RUN_MS ||
    terminal.completedAt > run.completedAt ||
    terminal.yardCounts.reduce((n, count) => n + count, 0) !== run.accepted ||
    previous.yardCounts.reduce((n, count) => n + count, 0) !== prior.accepted
  )
    throw Error(
      "Winning BYOT publication or its predecessor has inconsistent terminal evidence.",
    );

  const expected = ByotCursor.begin(previous, terminal.completedAt);
  if (
    !expected.ok ||
    expected.value.phase !== "arrivals" ||
    expected.value.sweepStart !== terminal.nextOffset
  )
    throw Error(
      "BYOT terminal sweep offset differs from the published predecessor.",
    );

  const path = [run];
  let remaining = BYOT_RUN_REQUESTS - run.pages;
  if (remaining < 0)
    throw Error("Winning BYOT sweep exceeds its pinned directory.");
  let nextStartedAt = run.startedAt;

  for (const attempt of earlier) {
    if (!remaining) break;
    if (attempt.completedAt > nextStartedAt || attempt.pages > remaining)
      continue;
    const saved = decode(attempt.to);
    if (saved.phase !== "arrivals" && saved.phase !== "search") continue;
    if (
      saved.startedAt !== terminal.completedAt ||
      saved.sweepStart !== terminal.nextOffset ||
      byotRequestsSent(saved) !== remaining ||
      ByotCursor.resume(attempt.to, previous, nextStartedAt).kind !== "resume"
    )
      continue;
    path.unshift(attempt);
    remaining -= attempt.pages;
    nextStartedAt = attempt.startedAt;
  }

  if (remaining)
    throw Error(
      "BYOT accepted run resumed a prefix whose exact failed-attempt cursor chain could not be established.",
    );

  const current = new Set(terminal.directory);
  const priorRetired = previous.cache.map((yard) =>
    yard.filter(
      ({ query, checkedAt }) =>
        !current.has(query) &&
        terminal.completedAt - checkedAt <= BYOT_RETIRED_QUERY_MAX_AGE_MS,
    ),
  );
  return {
    path,
    evidence: {
      sweepStartedAt: terminal.completedAt,
      offset: terminal.nextOffset,
      cacheSha256: hash(JSON.stringify(terminal.cache)),
      priorRetired,
      priorCounts: previous.yardCounts,
      yardCounts: terminal.yardCounts,
    },
  };
}

async function winner(run: Run) {
  const prefix = `ordinary-provider/v1/${source}/${run.runId}/`;
  const folder = resolve(input, prefix);
  const paths = (await readdir(folder, { recursive: true })).filter((name) =>
    /^\d+-\d+\/[a-f0-9]{64}-[a-f0-9-]{36}\.json\.gz$/.test(name),
  );
  if (!paths.length || paths.length > 512)
    throw Error(
      "Projection requires original private response receipts for every winning checkpoint.",
    );
  const segments = [];
  let total = 0;
  const limits = ordinaryProviderLimits(source);

  for (const name of paths) {
    const file = resolve(folder, name);
    const { size } = await stat(file);
    total += size;
    if (total > 128 * 1024 * 1024 || size > limits.archiveBytes)
      throw Error("Ordinary receipt objects exceed the bounded download size.");
    const payload = await Bun.file(file).bytes();
    if (payload.length !== size)
      throw Error("Ordinary receipt changed after its size was verified.");
    segments.push({ pathname: prefix + name, compressed: payload });
  }

  return compileOrdinaryProviderArchive(
    {
      source,
      runId: run.runId,
      origin: source === "byot" ? BYOT_ORIGIN : IPULLUPULL_ORIGIN,
      pages: run.pages,
      startCursor: run.from,
      terminalCursor: run.to,
    },
    segments,
  ).checkpoints;
}

try {
  const run = z.tuple([runRow]).parse(
    (
      await client.execute({
        sql: lookup + accepted + " AND r.id=?",
        args: [source, runId],
      })
    ).rows,
  )[0];
  const prior = z.tuple([runRow]).parse(
    (
      await client.execute({
        sql:
          lookup +
          accepted +
          " AND r.inventory_published_at<? ORDER BY r.inventory_published_at DESC LIMIT 1",
        args: [source, run.startedAt],
      })
    ).rows,
  )[0];
  const { commitStartedAt, publishedAt } = run;

  if (
    commitStartedAt === null ||
    publishedAt === null ||
    prior.publishedAt === null ||
    run.processed !== run.accepted + run.rejected + run.duplicates ||
    publishedAt < run.completedAt ||
    publishedAt < commitStartedAt ||
    commitStartedAt < run.startedAt
  )
    throw Error(
      "Ordinary published ledger has inconsistent clocks or donor counts.",
    );

  const earlier =
    source === "byot" && run.pages < BYOT_RUN_REQUESTS
      ? z
          .array(runRow)
          .max(40)
          .parse(
            (
              await client.execute({
                sql:
                  lookup +
                  ` AND r.schedule_key=? AND s.started_at>=? AND s.started_at<?
          AND s.status IN ('partial','error') AND s.pages_processed>0
          AND s.next_cursor<>s.start_cursor ORDER BY s.started_at DESC LIMIT 41`,
                args: [
                  source,
                  run.day,
                  run.startedAt - BYOT_MAX_RUN_MS,
                  run.startedAt,
                ],
              })
            ).rows,
          )
      : [];
  const proof = source === "byot" ? byotProof(run, prior, earlier) : null;
  if (
    source === "ipullupull" &&
    (run.from !== "0" || run.to !== "1" || run.pages !== 1)
  )
    throw Error(
      "iPull-uPull ordinary ledger does not prove one complete atomic census.",
    );

  const attempts = proof?.path ?? [run];
  const prefix = `archive/${source}/${run.day}/${runId}/`;
  const batches: { bytes: number; sha256: string }[] = [];
  let frame: string[] = [];
  let frameBytes = 2;
  let snapshotSha256 = "";
  let lastClock = 0;
  const frameLimit = 8 * 1024 * 1024;

  async function flush() {
    const bytes = Buffer.from("[" + frame.join(",") + "]");
    const sha256 = hash(bytes);
    await Bun.write(resolve(output, prefix + "batch/" + sha256), bytes, {
      createPath: true,
    });
    batches.push({ bytes: bytes.length, sha256 });
    frame = [];
    frameBytes = 2;
  }

  for (const attempt of attempts) {
    const folder = resolve(
      input,
      `ordinary-provider/v1/${source}/${attempt.runId}`,
    );
    if (!(await stat(folder).catch(() => null))?.isDirectory())
      throw Error(
        "Original winning receipt directory is unavailable for " +
          basename(folder),
      );
    const checkpoints = await winner(attempt);
    snapshotSha256 = checkpoints.at(-1)?.checkpoint.snapshotSha256 ?? "";

    for (const checkpoint of checkpoints)
      for (const row of checkpoint.attempts) {
        const {
          target,
          yard,
          method,
          sentAt,
          receivedAt,
          finishedAt,
          status,
          document,
        } = row;
        if (
          method !== "GET" ||
          row.requestSha256 !== hash("") ||
          sentAt < attempt.startedAt ||
          sentAt > attempt.completedAt ||
          (finishedAt ?? receivedAt ?? sentAt) > attempt.completedAt ||
          sentAt < lastClock
        )
          throw Error(
            "Retained physical request differs from its ordinary attempt window.",
          );

        lastClock = finishedAt ?? receivedAt ?? sentAt;

        if (document && (!document.nativeUtf8 || status !== 200))
          throw Error(
            "Accepted physical response lacks exact UTF-8 body evidence.",
          );
        if (status === 200 && !document)
          throw Error(
            "Winning HTTP 200 response is missing its original parser body.",
          );

        const entry = JSON.stringify({
          url: target,
          yard: yard ?? null,
          sentAt,
          receivedAt,
          finishedAt,
          status,
          body:
            document && document.nativeUtf8
              ? { text: document.text, ...document.nativeUtf8 }
              : null,
        });
        const size = Buffer.byteLength(entry);
        if (size + 2 > frameLimit)
          throw Error("One physical response exceeds the sealed batch limit.");
        if (frameBytes + size + 1 > frameLimit) await flush();
        frameBytes += size + (frame.length ? 1 : 0);
        frame.push(entry);
      }
  }

  if (frame.length) await flush();
  if (!batches.length || !snapshotSha256)
    throw Error("Winning source has no sealed body batches.");

  const manifest = Buffer.from(
    JSON.stringify({
      source,
      day: run.day,
      legacyRunId: runId,
      sourceRunId: run.sourceRunId,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      ordinaryClock: { commitStartedAt, publishedAt },
      predecessor: {
        sourceRunId: prior.sourceRunId,
        publishedAt: prior.publishedAt,
        accepted: prior.accepted,
      },
      accepted: run.accepted,
      processed: run.processed,
      rejected: run.rejected,
      duplicates: run.duplicates,
      snapshotSha256,
      batches,
      windows: attempts.map(({ runId, startedAt, completedAt, pages }) => ({
        runId,
        startedAt,
        completedAt,
        pages,
      })),
      ...(proof ? { byot: proof.evidence } : {}),
    }),
  );
  const manifestSha256 = hash(manifest);
  const manifestKey = prefix + "manifest/" + manifestSha256;
  await Bun.write(resolve(output, manifestKey), manifest, { createPath: true });
  console.log(
    JSON.stringify({
      source,
      runId,
      manifestSha256,
      manifestKey,
      batches: batches.length,
      attemptRuns: attempts.length,
    }),
  );
} finally {
  client.close();
}
