import { mkdir, readdir, copyFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve } from "node:path";
import { sha256 } from "@junkyard-index/crawlers/ordinary-provider-archive";
import { Effect, Schema } from "effect";
import {
  decodeWeberbrothersManifest,
  replayWeberbrothersDay,
  WeberbrothersManifest,
  WeberbrothersRun,
  weberbrothersArchivePrefix,
} from "../src/weberbrothers/archive.ts";

const AcceptedRun = Schema.fromJsonString(
  Schema.Struct({
    ...WeberbrothersRun.fields,
    startCursor: Schema.String,
    terminalCursor: Schema.NonEmptyString,
  }),
);

const [winnerFile, exportDirectory, outputDirectory] = process.argv.slice(2);

if (!winnerFile || !exportDirectory || !outputDirectory)
  throw new Error(
    "Pass the accepted run JSON, its retained Blob export directory, and a new output directory.",
  );

const winner = await Bun.file(winnerFile).text();

const { startCursor, terminalCursor, ...run } = await Effect.runPromise(
  Schema.decodeUnknownEffect(AcceptedRun)(winner, { onExcessProperty: "error" }).pipe(
    Effect.mapError(
      () => new Error("The accepted ordinary Weber Brothers run JSON has an invalid shape."),
    ),
  ),
);

const folder = resolve(exportDirectory);

const segments = [];

for (const entry of await readdir(folder, { withFileTypes: true })) {
  const range = /^(0|[1-9]\d*)-([1-9]\d*)$/u.exec(entry.name);
  const start = Number(range?.[1]);
  const end = Number(range?.[2]);

  if (!entry.isDirectory() || !range || start >= end || end > run.pages)
    throw new Error("The retained Weber Brothers export contains an invalid page range.");

  const directory = resolve(folder, entry.name);

  for (const file of await readdir(directory, { withFileTypes: true })) {
    const match = /^([0-9a-f]{64})-[0-9a-f-]{36}\.json\.gz$/u.exec(file.name);
    const digest = match?.[1];

    if (!file.isFile() || !digest || segments.length >= run.pages)
      throw new Error("The retained Weber Brothers export contains an invalid segment name.");

    segments.push({ digest, path: resolve(directory, file.name), start, end });
  }
}

segments.sort((a, b) => a.start - b.start);

const manifest = await Effect.runPromise(
  Schema.decodeUnknownEffect(WeberbrothersManifest)(
    {
      ...run,
      startCursorSha256: sha256(startCursor),
      terminalCursorSha256: sha256(terminalCursor),
      segments: segments.map((segment) => segment.digest),
    },
    { onExcessProperty: "error" },
  ),
);

const raw = JSON.stringify(manifest);
const closureSha256 = sha256(raw);
const { source, day, runId } = run;
const release = { source, day, runId, closureSha256 };

await Effect.runPromise(decodeWeberbrothersManifest(release, Buffer.from(raw)));

const archive = replayWeberbrothersDay(manifest);

for (const segment of segments) {
  const file = Bun.file(segment.path);

  if (!file.size || file.size > 24 * 1024 * 1024)
    throw new Error("A retained Weber Brothers archive segment is missing or oversized.");

  const result = await Effect.runPromise(archive.read(await file.bytes(), segment.digest));

  if (
    result.checkpoint.pagesBefore !== segment.start ||
    result.checkpoint.pagesAfter !== segment.end
  )
    throw new Error(
      "A retained Weber Brothers segment's content differs from its published page range.",
    );

  archive.append(result);
}

const verification = await Effect.runPromise(archive.finish);
const output = resolve(outputDirectory);

await mkdir(output, { mode: 0o700 });

const prefix = weberbrothersArchivePrefix(manifest);
const bodyDirectory = resolve(output, prefix, "segments");

await mkdir(bodyDirectory, { mode: 0o700, recursive: true });

for (const segment of segments) {
  await copyFile(
    segment.path,
    resolve(bodyDirectory, segment.digest + ".json.gz"),
    constants.COPYFILE_EXCL,
  );
}

await writeFile(resolve(output, prefix, closureSha256 + ".json"), raw, { mode: 0o600, flag: "wx" });

await writeFile(resolve(output, "release.json"), JSON.stringify(release) + "\n", {
  mode: 0o600,
  flag: "wx",
});

console.log(
  JSON.stringify({
    ...release,
    pages: verification.pages,
    bytes: verification.bytes,
    accepted: verification.vehicles.length,
    ...verification.accounting,
  }),
);
