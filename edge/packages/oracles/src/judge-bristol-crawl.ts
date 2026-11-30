import {
  BristolDocuments,
  ReceiptUnavailable,
  runBristolCensus,
} from "@junkyard-index/crawlers/bristol-census";
import { Clock, Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CaptureFailed } from "./private-capture.ts";

const Receipt = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)),
  url: Schema.NonEmptyString,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 * 1024 * 1024 })),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});

const Manifest = Schema.Array(Receipt).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(26001),
  Schema.makeFilter((rows) => new Set(rows.map((row) => row.name)).size === rows.length),
);

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const Expected = Schema.Struct({
  vehicles: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
  yards: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
  observedVins: Schema.Array(Schema.String),
  accounting: Schema.Struct({
    recordsProcessed: count,
    recordsRejected: count,
    recordsExcluded: count,
    duplicateVehicles: count,
  }),
});

function privateJson(path: string) {
  return Effect.tryPromise({
    try: () => Bun.file(path).text(),
    catch: () =>
      new CaptureFailed({ message: "Private Bristol oracle input is missing or invalid JSON." }),
  });
}

await Effect.runPromise(
  Effect.gen(function* () {
    const archive = process.argv[2];

    if (!archive)
      return yield* new CaptureFailed({ message: "Pass the private Bristol archive directory." });

    const rows = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))(
      yield* privateJson(join(archive, "manifest.json")),
    ).pipe(
      Effect.mapError(
        () =>
          new CaptureFailed({
            message: "Invalid Bristol receipt manifest. Check names, lengths and SHA-256 digests.",
          }),
      ),
    );

    const expected = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Expected))(
      yield* privateJson(join(archive, "expected.json")),
      { onExcessProperty: "error" },
    ).pipe(
      Effect.mapError(
        () =>
          new CaptureFailed({
            message:
              "Invalid Bristol production connector output. Rebuild the private golden master.",
          }),
      ),
    );

    let reads = 0;

    const census = yield* runBristolCensus({
      id: "offline-replay",
      startedAt: yield* Clock.currentTimeMillis,
      previousAcceptedCount: null,
    }).pipe(
      Effect.provideService(BristolDocuments, {
        read: (_, ordinal, url) =>
          Effect.gen(function* () {
            const row = rows[ordinal];

            if (ordinal !== reads || !row || row.url !== url)
              return yield* new ReceiptUnavailable({
                ordinal,
                url,
                message: "Archive order or destination differs from the native traversal.",
              });

            const raw = yield* Effect.tryPromise({
              try: async () => {
                const file = Bun.file(join(archive, "bodies", row.name + ".html"));

                if (file.size !== row.bytes) throw new Error("size mismatch");
                const bytes = new Uint8Array(await file.arrayBuffer());

                if (
                  bytes.length !== row.bytes ||
                  createHash("sha256").update(bytes).digest("hex") !== row.sha256
                )
                  throw new Error("digest mismatch");

                return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
              },
              catch: () =>
                new ReceiptUnavailable({
                  ordinal,
                  url,
                  message: "Archived HTML is missing, corrupted or invalid UTF-8.",
                }),
            });

            reads++;

            return raw;
          }),
      }),
    );

    const { rejections, ...actual } = census;

    if (
      reads !== rows.length ||
      rejections.length !== expected.accounting.recordsRejected ||
      !isDeepStrictEqual(actual, expected)
    )
      return yield* new CaptureFailed({
        message:
          "Bristol candidate differs from the complete recorded production run. Inspect the private archive before publication.",
      });
    yield* Effect.logInfo("Bristol production archive matched", {
      documents: reads,
      bytes: rows.reduce((n, row) => n + row.bytes, 0),
      accepted: actual.vehicles.length,
      observedVins: actual.observedVins.length,
      yards: actual.yards.length,
      ...actual.accounting,
    });
  }),
);
