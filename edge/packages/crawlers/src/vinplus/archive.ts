import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import {
  runVinplusCensus,
  VINPLUS_MAX_DOCUMENT_BYTES,
  VINPLUS_MAX_REQUESTS,
  VinplusDocuments,
  VinplusReceiptUnavailable,
} from "./census.ts";
import { VinplusRejected } from "./error.ts";
import { VINPLUS_TENANTS } from "./roster.ts";
import { VINPLUS_MAX_YARD_REQUESTS } from "./traversal.ts";

export const VINPLUS_MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
export const VinplusDigest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

export const VinplusReplay = Schema.Struct({
  archiveDigest: VinplusDigest,
  startedAt: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8_640_000_000_000_000 })),
  previousAcceptedCount: Schema.NullOr(Schema.Natural),
});

const sha256 = (raw: string) => createHash("sha256").update(raw).digest("hex");

const archive = Schema.fromJsonString(
  Schema.Struct({
    source: Schema.Literal("vinplus"),
    version: Schema.Literal(1),
    phase: Schema.Literal("complete"),
    scope: VinplusDigest,
    checksum: VinplusDigest,
    yards: Schema.Array(
      Schema.Array(Schema.String.check(Schema.isMaxLength(VINPLUS_MAX_DOCUMENT_BYTES))).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(VINPLUS_MAX_YARD_REQUESTS),
      ),
    ).check(Schema.isMinLength(VINPLUS_TENANTS.length), Schema.isMaxLength(VINPLUS_TENANTS.length)),
  }),
);

export function replayVinplusArchive(input: typeof VinplusReplay.Type, raw: string) {
  return Effect.gen(function* () {
    const replay = yield* Schema.decodeUnknownEffect(VinplusReplay)(input, {
      onExcessProperty: "error",
    });

    const invalid = (message: string) => new VinplusRejected({ message, retryable: false });

    if (!raw || Buffer.byteLength(raw) > VINPLUS_MAX_ARCHIVE_BYTES)
      return yield* invalid("VinPlus archive is empty or exceeds 16 MiB.");

    if (sha256(raw) !== replay.archiveDigest)
      return yield* invalid("VinPlus terminal archive differs from its immutable address.");

    const cursor = yield* Schema.decodeUnknownEffect(archive)(raw, { onExcessProperty: "error" });

    if (
      cursor.scope !== sha256(JSON.stringify(VINPLUS_TENANTS)) ||
      cursor.checksum !== sha256(JSON.stringify({ ...cursor, checksum: undefined }))
    )
      return yield* invalid("VinPlus archive checksum or configured yard roster changed.");

    const total = cursor.yards.reduce((sum, yard) => sum + yard.length, 0);

    if (total > VINPLUS_MAX_REQUESTS)
      return yield* invalid("VinPlus terminal archive exceeds the request limit.");

    const byCode = new Map(
      VINPLUS_TENANTS.map((tenant, index) => [tenant.yard.code, cursor.yards[index]]),
    );

    const result = yield* runVinplusCensus(replay.startedAt, replay.previousAcceptedCount).pipe(
      Effect.provideService(VinplusDocuments, {
        read: (ordinal, control) => {
          const body = byCode.get(control.yard)?.[ordinal];

          return body === undefined
            ? Effect.fail(
                new VinplusReceiptUnavailable({
                  ordinal,
                  yard: control.yard,
                  message: "VinPlus archive ended before the required native control.",
                }),
              )
            : Effect.succeed(body);
        },
      }),
    );

    if (total !== result.controls)
      return yield* invalid("VinPlus archive has additional responses after terminal controls.");

    return result;
  });
}

export function summarizeVinplusCensus(
  result: Effect.Success<ReturnType<typeof replayVinplusArchive>>,
) {
  const counts = new Map<string, number>();

  for (const vehicle of result.vehicles)
    counts.set(vehicle.locationCode, (counts.get(vehicle.locationCode) ?? 0) + 1);

  return {
    digest: sha256(JSON.stringify(result)),
    controls: result.controls,
    bytes: result.bytes,
    accepted: result.vehicles.length,
    observedVins: result.observedVins.length,
    yards: result.yards.map((yard) => ({ code: yard.code, accepted: counts.get(yard.code) ?? 0 })),
    ...result.accounting,
    warnings: result.warnings,
  };
}
