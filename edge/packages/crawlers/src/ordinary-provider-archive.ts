import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { Effect, Schema } from "effect";

const maximumSegmentBytes = 24 * 1024 * 1024;
const maximumBodyBytes = 16 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export const sha256 = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

export const ArchiveDigest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const count = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
const time = Schema.NullOr(count);
const bodyBytes = count.check(Schema.isBetween({ minimum: 1, maximum: maximumBodyBytes }));

const Document = Schema.Struct({
  text: Schema.NonEmptyString.check(Schema.isMaxLength(maximumBodyBytes)),
  bytes: bodyBytes,
  sha256: ArchiveDigest,
  nativeUtf8: Schema.optionalKey(
    Schema.Struct({ bytes: bodyBytes, sha256: ArchiveDigest, bom: Schema.Boolean }),
  ),
});

const Archive = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    encoding: Schema.Literal("parser-input-utf8"),
    source: Schema.String.check(Schema.isPattern(/^[a-z0-9]+$/u)),
    step: Schema.Struct({
      runId: Schema.String.check(Schema.isUUID()),
      stepId: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
      attempt: count.check(Schema.isGreaterThanOrEqualTo(1)),
    }),
    checkpoint: Schema.Struct({
      beforeSha256: ArchiveDigest,
      afterSha256: ArchiveDigest,
      pagesBefore: count,
      pagesAfter: count,
      snapshotSha256: ArchiveDigest,
    }),
    attempts: Schema.Array(
      Schema.Struct({
        target: Schema.String,
        yard: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/u))),
        method: Schema.Literals(["GET", "POST"]),
        requestSha256: ArchiveDigest,
        sentAt: count,
        receivedAt: time,
        finishedAt: time,
        status: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 599 }))),
        document: Schema.NullOr(Document),
      }),
    ).check(Schema.isMaxLength(64)),
  }),
);

export type OrdinaryProviderArchive = typeof Archive.Type;

export class OrdinaryArchiveError extends Schema.TaggedError<OrdinaryArchiveError>()(
  "OrdinaryArchiveError",
  { message: Schema.String },
) {}

export const invalidArchive = (message: string) => new OrdinaryArchiveError({ message });

export const decodeOrdinaryProviderSegment = Effect.fnUntraced(function* (
  compressed: Uint8Array,
  expectedSha256: string,
) {
  if (!compressed.length || compressed.length > maximumSegmentBytes)
    return yield* invalidArchive("Ordinary response archive compressed size exceeds its bound.");

  const raw = yield* Effect.try({
    try: () => gunzipSync(compressed, { maxOutputLength: maximumSegmentBytes }),
    catch: () =>
      invalidArchive("Ordinary response archive cannot be decompressed within its bound."),
  });

  if (sha256(raw) !== expectedSha256)
    return yield* invalidArchive("Ordinary response archive bytes differ from the sealed day.");

  const text = yield* Effect.try({
    try: () => utf8.decode(raw),
    catch: () => invalidArchive("Ordinary response archive is outside the UTF-8 contract."),
  });

  return yield* Schema.decodeUnknownEffect(Archive)(text, { onExcessProperty: "error" }).pipe(
    Effect.mapError(() => invalidArchive("Ordinary response archive has an invalid shape.")),
  );
});

export function verifiedNativeUtf8(document: typeof Document.Type, maximumBytes: number) {
  const native = document.nativeUtf8;

  if (
    !native ||
    native.bytes > maximumBytes ||
    native.bytes !== document.bytes + (native.bom ? 3 : 0)
  )
    return false;

  const encoded = Buffer.from(document.text);

  if (encoded.length !== document.bytes || sha256(encoded) !== document.sha256) return false;

  return (
    sha256(native.bom ? Buffer.concat([Uint8Array.of(0xef, 0xbb, 0xbf), encoded]) : encoded) ===
    native.sha256
  );
}

export function ordinarySnapshotDigest(
  vehicles: readonly { vin: string; locationCode: string }[],
  observedVins: readonly string[],
) {
  const membership = vehicles
    .map(({ vin, locationCode }) => JSON.stringify([vin, locationCode]))
    .sort();

  return sha256(JSON.stringify([membership, [...new Set(observedVins)].sort()]));
}
