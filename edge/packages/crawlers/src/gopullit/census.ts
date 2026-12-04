import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { GopullitInventoryPageSchema, GoPullItArchiveError } from "./wire.ts";
import {
  hasGopullitVehicleMetadata,
  resolveGopullitLocation,
  transformGopullitVehicle,
} from "./vehicle.ts";

const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const page = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5000 }));

const receipt = Schema.Struct({
  page,
  sha256: digest,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 * 1024 * 1024 })),
});

const GopullitManifest = Schema.Struct({
  pages: Schema.Natural,
  processed: Schema.Natural,
  skipped: Schema.Natural,
  accepted: Schema.Natural,
  chunks: Schema.NonEmptyArray(
    Schema.Struct({ snapshotSha256: digest, responses: Schema.NonEmptyArray(receipt) }),
  ),
});

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(GopullitInventoryPageSchema));
const error = (message: string) => new GoPullItArchiveError({ message });

type Vehicle = NonNullable<ReturnType<typeof transformGopullitVehicle>>;

type ResponseReceipt = typeof receipt.Type;

type Read<E, R> = (response: ResponseReceipt) => Effect.Effect<Uint8Array, E, R>;

const readPage = Effect.fnUntraced(function* <E, R>(response: ResponseReceipt, read: Read<E, R>) {
  const body = yield* read(response);

  if (
    body.byteLength !== response.bytes ||
    createHash("sha256").update(body).digest("hex") !== response.sha256
  )
    return yield* error(
      `Go Pull-It page ${response.page} differs from its original receipt. Restore its retained body.`,
    );

  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(body),
    catch: () => error(`Go Pull-It page ${response.page} contains invalid UTF-8.`),
  });

  return yield* decode(text).pipe(
    Effect.mapError(() => error(`Go Pull-It page ${response.page} has an invalid catalog entry.`)),
  );
});

export const replayGopullit = Effect.fnUntraced(function* <E, R>(
  manifestText: string,
  read: Read<E, R>,
) {
  const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GopullitManifest))(
    manifestText,
  ).pipe(
    Effect.mapError(() => error("Go Pull-It manifest has invalid counters or page receipts.")),
  );

  const vehicles = new Map<string, Vehicle>();
  let expectedPage = 1;
  let pages = 0;
  let processed = 0;
  let skipped = 0;
  let emitted = 0;
  let terminal = false;

  for (const chunk of manifest.chunks) {
    if (terminal)
      return yield* error("Go Pull-It has a checkpoint after its terminal catalog page.");
    const members = new Map<string, Vehicle>();

    for (const response of chunk.responses) {
      if (response.page !== expectedPage++)
        return yield* error("Go Pull-It page numbers must be contiguous in catalog order.");
      const records = yield* readPage(response, read);

      if (records.length > 10 || (terminal && records.length > 0))
        return yield* error(
          `Go Pull-It page ${response.page} exceeds its size or follows a terminal response.`,
        );
      terminal = records.length < 10;

      if (records.length) pages++;
      processed += records.length;

      for (const record of records) {
        if (!hasGopullitVehicleMetadata(record)) {
          skipped++;
          continue;
        }

        const location = resolveGopullitLocation(record);

        if (!location)
          return yield* error(
            `Go Pull-It record ${record.id} has an unknown yard. Verify its location before publication.`,
          );
        const vehicle = transformGopullitVehicle(record, location);

        if (!vehicle)
          return yield* error(`Go Pull-It record ${record.id} has invalid vehicle metadata.`);

        if (!members.has(vehicle.vin)) members.set(vehicle.vin, vehicle);
      }
    }

    const membership = Array.from(members.values(), (v) =>
      JSON.stringify([v.vin, v.locationCode]),
    ).sort();

    if (
      createHash("sha256")
        .update(JSON.stringify([membership, []]))
        .digest("hex") !== chunk.snapshotSha256
    )
      return yield* error(
        "Go Pull-It VINs or yard assignments differ from the winning checkpoint.",
      );

    emitted += members.size;

    for (const [vin, vehicle] of members) if (!vehicles.has(vin)) vehicles.set(vin, vehicle);
  }

  if (
    !terminal ||
    !processed ||
    skipped / processed > 0.1 ||
    pages !== manifest.pages ||
    processed !== manifest.processed ||
    skipped !== manifest.skipped ||
    vehicles.size !== manifest.accepted
  )
    return yield* error(
      "Go Pull-It replay does not match the terminal page and accepted ledger counters.",
    );

  return {
    vehicles: [...vehicles.values()],
    pages,
    processed,
    skipped,
    emitted,
    duplicateRecords: processed - skipped - vehicles.size,
  };
});
