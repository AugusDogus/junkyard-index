import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { ChaseReceiptUnavailable } from "./census.ts";
import { CHASENCARS_CATALOG, CHASENCARS_OWNER, CHASENCARS_YARD_URL } from "./yard.ts";

export const TulsaControlUrls = [
  CHASENCARS_OWNER,
  CHASENCARS_YARD_URL,
  CHASENCARS_CATALOG,
  CHASENCARS_CATALOG,
  CHASENCARS_YARD_URL,
  CHASENCARS_OWNER,
] as const;

const uuid = Schema.String.check(Schema.isUUID(4));
const hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

export const TulsaDocumentReceipt = Schema.Struct({
  ordinal: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
  url: Schema.Literals([CHASENCARS_OWNER, CHASENCARS_YARD_URL, CHASENCARS_CATALOG]),
  attempt: uuid,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 * 1024 * 1024 })),
  sha256: hash,
});

export type TulsaDocumentReceipt = typeof TulsaDocumentReceipt.Type;

export const TulsaTranscript = Schema.Struct({
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  workerStart: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8640000000000000 })),
  ordinaryRun: uuid,
  receipts: Schema.Array(TulsaDocumentReceipt).check(
    Schema.isBetweenLength(6, 6),
    Schema.makeFilter(
      (rows) =>
        rows.every((r, i) => r.ordinal === i && r.url === TulsaControlUrls[i]) &&
        new Set(rows.map((r) => r.attempt)).size === 6,
    ),
  ),
}).check(
  Schema.makeFilter((run) => new Date(run.workerStart).toISOString().slice(0, 10) === run.day),
);

export function prepareTulsaDocuments<E, R>(
  input: typeof TulsaTranscript.Type,
  load: (receipt: TulsaDocumentReceipt) => Effect.Effect<Uint8Array, E, R>,
) {
  return Effect.gen(function* () {
    const run = yield* Schema.decodeUnknownEffect(TulsaTranscript)(input, {
      onExcessProperty: "error",
    });

    const bodies = yield* Effect.forEach(run.receipts, (row) =>
      Effect.gen(function* () {
        const bytes = yield* load(row);

        const invalid = (message: string) =>
          new ChaseReceiptUnavailable({ ordinal: row.ordinal, url: row.url, message });

        if (
          bytes.length !== row.bytes ||
          createHash("sha256").update(bytes).digest("hex") !== row.sha256
        )
          return yield* invalid(
            "Tulsa native body differs from its admitted receipt. Retain the prior publication.",
          );

        return yield* Effect.try({
          try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
          catch: () => invalid("Tulsa native body is not valid UTF-8."),
        });
      }),
    );

    return {
      run,
      documents: {
        read: (ordinal: number, url: string) => {
          const body = bodies[ordinal];

          return body !== undefined && run.receipts[ordinal]?.url === url
            ? Effect.succeed(body)
            : Effect.fail(
                new ChaseReceiptUnavailable({
                  ordinal,
                  url,
                  message: "Tulsa crawler destination differs from the verified receipt.",
                }),
              );
        },
      },
    };
  });
}
