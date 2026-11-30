import {
  ChaseDocuments,
  ChaseReceiptUnavailable,
  runChaseCensus,
} from "@junkyard-index/crawlers/chasencars-census";
import { Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CaptureFailed } from "./private-capture.ts";

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const object = Schema.Record(Schema.String, Schema.Json);

const keys = [
  "r3-chase-root",
  "r3-chase-yard",
  "r3-chase-inventory",
  "r3-chase-closing-inventory",
  "r3-chase-closing-yard",
  "r3-chase-closing-owner",
] as const;

const bytes = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 * 1024 * 1024 }));

const Captured = Schema.Struct({
  url: Schema.String,
  status: Schema.Literal(200),
  bodyComplete: Schema.Literal(true),
  startedAt: Schema.String,
  completedAt: Schema.String,
  bytes,
});

const Verification = Schema.Struct({
  source: Schema.Literal("chasencars"),
  status: Schema.Literal("complete"),
  validation: Schema.Struct({
    status: Schema.Literal("accepted"),
    errors: Schema.Array(Schema.String).check(Schema.isMaxLength(0)),
  }),
  observedVins: count,
  acceptedDonors: count,
  reviewedYard: object,
  accounting: Schema.Struct({
    recordsProcessed: count,
    recordsRejected: count,
    recordsExcluded: count,
    duplicateVehicles: count,
  }),
  responseHashes: Schema.Array(
    Schema.Struct({
      key: Schema.Literals(keys),
      bytes,
      sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
      startedAt: Schema.String,
      completedAt: Schema.String,
    }),
  ).check(
    Schema.isMinLength(6),
    Schema.isMaxLength(6),
    Schema.makeFilter((rows) => new Set(rows.map((row) => row.key)).size === 6),
  ),
});

const readJson = <S extends Schema.Top>(path: string, schema: S) =>
  Effect.tryPromise({
    try: () => Bun.file(path).text(),
    catch: () =>
      new CaptureFailed({ message: "Missing private Chase N Cars oracle file: " + path }),
  }).pipe(Effect.flatMap((raw) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(raw)));

await Effect.runPromise(
  Effect.gen(function* () {
    const root = process.argv[2];

    if (!root)
      return yield* new CaptureFailed({
        message: "Pass the private November 15 provider qualification archive directory.",
      });
    const inputs = join(root, "research", "ks_ok_nm_tx");
    const proof = yield* readJson(join(root, "chasencars-root-verification.json"), Verification);

    const expected = yield* readJson(
      join(inputs, "chasencars-qualified-candidates.json"),
      Schema.Array(object),
    );

    const rejected = yield* readJson(
      join(inputs, "chasencars-rejected-observations.json"),
      Schema.Array(object),
    );

    let reads = 0;

    const census = yield* runChaseCensus(null).pipe(
      Effect.provideService(ChaseDocuments, {
        read: (ordinal, url) =>
          Effect.gen(function* () {
            const key = keys[ordinal];
            const row = proof.responseHashes.find((r) => r.key === key);

            if (!key || !row || reads !== ordinal)
              return yield* new ChaseReceiptUnavailable({
                ordinal,
                url,
                message: "Missing original receipt for the requested census step.",
              });
            const base = join(inputs, "evidence", key);

            const receipt = yield* readJson(base + ".json", Captured).pipe(
              Effect.mapError(
                () =>
                  new ChaseReceiptUnavailable({
                    ordinal,
                    url,
                    message: "Cannot read complete HTTP 200 evidence for " + key,
                  }),
              ),
            );

            if (
              receipt.url !== url ||
              receipt.bytes !== row.bytes ||
              receipt.startedAt !== row.startedAt ||
              receipt.completedAt !== row.completedAt
            )
              return yield* new ChaseReceiptUnavailable({
                ordinal,
                url,
                message:
                  "Native response destination, date or size differs from the recorded verification.",
              });

            const raw = yield* Effect.tryPromise({
              try: async () => {
                const file = Bun.file(base + ".body");

                if (file.size !== row.bytes) throw new Error("length mismatch");
                const bytes = new Uint8Array(await file.arrayBuffer());

                if (
                  bytes.length !== row.bytes ||
                  createHash("sha256").update(bytes).digest("hex") !== row.sha256
                )
                  throw new Error("digest mismatch");

                return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
              },
              catch: () =>
                new ChaseReceiptUnavailable({
                  ordinal,
                  url,
                  message: "Native response bytes failed the length, digest or UTF-8 check.",
                }),
            });

            reads++;

            return raw;
          }),
      }),
    );

    if (
      proof.observedVins !== 0 ||
      census.observedVins.length !== 0 ||
      reads !== keys.length ||
      census.vehicles.length !== proof.acceptedDonors ||
      !isDeepStrictEqual(census.yards, [proof.reviewedYard]) ||
      !isDeepStrictEqual(census.vehicles, expected) ||
      !isDeepStrictEqual(census.rejections, rejected) ||
      !isDeepStrictEqual(census.accounting, proof.accounting)
    ) {
      return yield* new CaptureFailed({
        message:
          "Tulsa vehicles, rejects, observed identities, yard or accounting differ from the dated legacy census. Inspect the private archive before publication.",
      });
    }

    yield* Effect.logInfo("Chase N Cars production archive matched", {
      documents: reads,
      bytes: proof.responseHashes.reduce((n, r) => n + r.bytes, 0),
      vehicles: expected.length,
      fields: expected.reduce((n, v) => n + Object.keys(v).length, 0),
      yards: census.yards.length,
      observedVins: census.observedVins.length,
      ...census.accounting,
    });
  }),
);
