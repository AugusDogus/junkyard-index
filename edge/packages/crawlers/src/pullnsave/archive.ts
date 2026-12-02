import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { InvalidPullNSaveCensus, PullNSaveDocuments, runPullNSaveCensus } from "./census.ts";

const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const epoch = Schema.Natural.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));
const maximumBody = 2 * 1024 * 1024;
const maximumManifest = 512 * 1024;

const receipt = Schema.Struct({
  url: Schema.String,
  method: Schema.Literals(["GET", "POST"]),
  requestBody: Schema.NullOr(Schema.String),
  status: Schema.Literal(200),
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maximumBody })),
  sha256: digest,
});

const PullNSaveManifest = Schema.fromJsonString(
  Schema.Struct({
    source: Schema.Literal("pullnsave"),
    runId: Schema.String.check(Schema.isUUID(4)),
    startedAt: epoch,
    responses: Schema.Array(receipt).check(Schema.isBetweenLength(2, 1100)),
  }),
);

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fail = (message: string) => new InvalidPullNSaveCensus({ message });

const utf8 = (bytes: Uint8Array) =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => fail("Pull-N-Save archive contains invalid UTF-8."),
  });

export function replayPullNSaveArchive(
  manifestBytes: Uint8Array,
  approvedManifestSha256: string,
  readBody: (sha256: string, maximumBytes: number) => Promise<Uint8Array>,
) {
  return Effect.gen(function* () {
    if (manifestBytes.length > maximumManifest || hash(manifestBytes) !== approvedManifestSha256)
      return yield* fail("Pull-N-Save manifest size or digest differs from the approved archive.");

    const manifest = yield* Schema.decodeUnknownEffect(PullNSaveManifest)(
      yield* utf8(manifestBytes),
      { onExcessProperty: "error" },
    );

    let bytes = 0;

    const result = yield* runPullNSaveCensus().pipe(
      Effect.provideService(PullNSaveDocuments, {
        read: (ordinal, request) =>
          Effect.gen(function* () {
            const row = manifest.responses[ordinal];

            if (
              !row ||
              row.url !== request.url ||
              row.method !== request.method ||
              row.requestBody !== request.body
            )
              return yield* fail(
                `Pull-N-Save receipt ${ordinal + 1} does not match ${request.method} ${request.url} ${request.body ?? ""}.`,
              );

            const raw = yield* Effect.tryPromise({
              try: () => readBody(row.sha256, row.bytes),
              catch: () =>
                fail(`Cannot read Pull-N-Save response bytes at ordinal ${ordinal + 1}.`),
            });

            if (raw.length !== row.bytes || hash(raw) !== row.sha256)
              return yield* fail(
                `Pull-N-Save response bytes at ordinal ${ordinal + 1} differ from the recorded receipt.`,
              );
            bytes += raw.length;

            return yield* utf8(raw);
          }),
        finish: (documents) =>
          documents === manifest.responses.length
            ? Effect.void
            : Effect.fail(
                fail(
                  "Pull-N-Save archive has unconsumed receipts after the terminal catalog page.",
                ),
              ),
      }),
    );

    return {
      ...result,
      source: manifest.source,
      runId: manifest.runId,
      day: new Date(manifest.startedAt).toISOString().slice(0, 10),
      startedAt: manifest.startedAt,
      closureSha256: approvedManifestSha256,
      bytes,
    };
  });
}
