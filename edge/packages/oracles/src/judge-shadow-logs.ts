import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { captureLog, LogsResponse } from "./algolia-log.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { ArchivedLog } from "./shadow-log-page.ts";
import { ShadowExport, corroborate } from "./shadow-log-window.ts";

const fail = (message: string) => new CaptureFailed({ message });

const read = (path: string) =>
  Effect.tryPromise({
    try: () => Bun.file(path).text(),
    catch: () => fail("Could not read a private input file."),
  });

const digest = (body: string) => createHash("sha256").update(body).digest("hex");
const rows = Schema.Array(ArchivedLog);

const program = Effect.gen(function* () {
  const [source, archive, destination, ...extra] = process.argv.slice(2);

  if (!source || !archive || !destination || extra.length)
    return yield* fail(
      "Pass a private 48-hour shadow export, the trusted Algolia log archive, and a new private receipt filename.",
    );

  const rawExport = yield* read(source),
    rawLogs = yield* read(archive);

  const window = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ShadowExport))(rawExport, {
    onExcessProperty: "error",
  }).pipe(
    Effect.mapError(() =>
      fail(
        "Malformed shadow export. Check the 48 UTC buckets, receiver timestamps, accepted counters and reviewed request schema.",
      ),
    ),
  );

  const logs = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(rows))(rawLogs).pipe(
    Effect.catch(() =>
      Schema.decodeUnknownEffect(LogsResponse)(rawLogs).pipe(
        Effect.flatMap((native) =>
          Effect.try({
            try: () => native.logs.map(captureLog),
            catch: () => fail("Invalid archive URL."),
          }),
        ),
        Effect.flatMap(Schema.decodeUnknownEffect(rows)),
      ),
    ),
    Effect.mapError(() =>
      fail("Malformed Algolia archive. Supply a raw GET /1/logs response or capture:algolia rows."),
    ),
  );

  const { summary, matches } = corroborate(window, logs);
  yield* publishCapture(
    destination,
    JSON.stringify({
      version: 1,
      windowStart: window.start,
      windowEnd: window.end,
      shadowSha256: digest(rawExport),
      archiveSha256: digest(rawLogs),
      summary,
      matches,
    }),
  );
  yield* Effect.logInfo("Offline physical search evidence", summary);

  if (!summary.recordedBackendEvidenceSufficient)
    return yield* fail(
      "Recorded backend evidence is insufficient. Inspect conflicting batches, archive coverage and partial pages in the private receipt.",
    );
});

await Effect.runPromise(program);
