import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { ChesterfieldDonor, chesterfieldYardName } from "./donor.ts";
import { ChesterfieldQuery, ChesterfieldDirectory } from "./form.ts";
import type { ChesterfieldRecord } from "./inventory.ts";
import { readChesterfieldQuery } from "./page.ts";
import { chesterfieldPhotoIdentity } from "./photo.ts";
import { transformChesterfieldDonor, chesterfieldPhotoOrigin } from "./vehicle.ts";
import { CHESTERFIELD_YARDS } from "./yard.ts";

const sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const stock = Schema.String.check(Schema.isPattern(/^\d{12}$/));

const control = Schema.Struct({
  yard: Schema.Literals(["Richmond", "Fort Lee", "Southside"]),
  stock,
  identity: sha,
});

const donorKey = (row: { yard: string; stock: string }) => JSON.stringify([row.yard, row.stock]);
const queryKey = (row: ChesterfieldQuery) => row.makeId + "/" + row.modelId;

export const ChesterfieldCatalog = Schema.Struct({
  asOfMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8640000000000000 })),
  previousAcceptedCount: Schema.NullOr(Schema.Natural),
  appOrigin: Schema.String,
  directory: ChesterfieldDirectory,
  queries: Schema.Array(ChesterfieldQuery).check(
    Schema.isBetweenLength(1, 10000),
    Schema.makeFilter((rows) => new Set(rows.map(queryKey)).size === rows.length),
  ),
  controls: Schema.Array(control).check(
    Schema.isBetweenLength(3, 200),
    Schema.makeFilter(
      (rows) =>
        new Set(rows.map(donorKey)).size === rows.length &&
        new Set(rows.map((row) => row.yard)).size === 3,
    ),
  ),
});

export class ChesterfieldEvidenceError extends Schema.TaggedError<ChesterfieldEvidenceError>()(
  "ChesterfieldEvidenceError",
  { message: Schema.String },
) {}

const fail = (message: string) => new ChesterfieldEvidenceError({ message });
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

export const chesterfieldIdentity = (r: ChesterfieldRecord) =>
  hash(JSON.stringify([r.yard, r.stock, r.vin, r.year, r.make, r.model]));

const description = (r: ChesterfieldRecord) =>
  hash(
    JSON.stringify({ ...r, images: r.images.map((url) => chesterfieldPhotoIdentity(url) ?? url) }),
  );

export type ChesterfieldEvidence = {
  /** SHA-256 and length are read from a separate immutable HTTP receipt. */
  page: (
    query: ChesterfieldQuery,
  ) => Effect.Effect<
    { sha256: string; length: number; bytes: Uint8Array },
    ChesterfieldEvidenceError
  >;
  /** Only photos previously decoded and read back by the application may be returned. */
  photo: (
    blob: string,
  ) => Effect.Effect<{ sha256: string; bytes: Uint8Array }, ChesterfieldEvidenceError>;
};

export function replayChesterfield(
  input: typeof ChesterfieldCatalog.Type,
  evidence: ChesterfieldEvidence,
) {
  return Effect.gen(function* () {
    const plan = yield* Schema.decodeUnknownEffect(ChesterfieldCatalog)(input, {
      onExcessProperty: "error",
    });

    if (plan.queries.some((q) => !plan.directory.makes.some((m) => m.id === q.makeId)))
      return yield* fail("Chesterfield query refers to a make outside its native directory.");

    const appOrigin = yield* Effect.try({
      try: () => chesterfieldPhotoOrigin(plan.appOrigin),
      catch: () => fail("Invalid Chesterfield photo application origin."),
    });

    const vehicles: ReturnType<typeof transformChesterfieldDonor>[] = [];
    const seen = new Map<string, { description: string; identity: string }>();

    const owners = new Set<string>(),
      blobs = new Set<string>(),
      photos = new Set<string>();

    const observedVins: string[] = [];

    const byYard = new Map(
      Object.keys(CHESTERFIELD_YARDS).map((name) => [name, { accepted: 0, rejected: 0 }]),
    );

    let recordsProcessed = 0,
      recordsRejected = 0,
      duplicateVehicles = 0;

    for (const query of plan.queries) {
      const page = yield* evidence.page(query);

      if (
        page.length < 1 ||
        page.length > 8_000_000 ||
        page.bytes.length !== page.length ||
        hash(page.bytes) !== page.sha256
      )
        return yield* fail("Recorded Chesterfield query bytes or digest changed.");

      const html = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(page.bytes),
        catch: () => fail("Chesterfield query body is not valid UTF-8."),
      });

      const rows = yield* readChesterfieldQuery(query, html, plan.directory);

      for (const row of rows) {
        const yard = chesterfieldYardName(row.yard);
        const counts = yard && byYard.get(yard);

        if (!counts || !/^\d{12}$/.test(row.stock))
          return yield* fail("Chesterfield row has an unidentified yard or native stock.");
        recordsProcessed++;

        const key = donorKey(row),
          signature = description(row),
          previous = seen.get(key);

        if (previous) {
          if (previous.description !== signature)
            return yield* fail("Repeated Chesterfield donor has a changed description.");
          duplicateVehicles++;
          continue;
        }

        seen.set(key, { description: signature, identity: chesterfieldIdentity(row) });
        const result = ChesterfieldDonor.parse(row, plan.asOfMs);
        const vin = result.status === "available" ? result.donor.vin : result.vin;

        if (vin && owners.has(vin))
          return yield* fail("Chesterfield VIN has two native stock owners.");

        if (vin) owners.add(vin);

        if (result.status === "incomplete") {
          recordsRejected++;
          counts.rejected++;

          if (vin) observedVins.push(vin);
          continue;
        }

        const donor = result.donor;
        let photoHash: string | null = null;

        if (donor.blobIdentity !== null) {
          if (blobs.has(donor.blobIdentity))
            return yield* fail("Chesterfield donors share one native photo owner.");
          blobs.add(donor.blobIdentity);
          const photo = yield* evidence.photo(donor.blobIdentity);

          if (
            photo.bytes.length === 0 ||
            photo.bytes.length > 4_000_000 ||
            hash(photo.bytes) !== photo.sha256 ||
            photos.has(photo.sha256)
          )
            return yield* fail(
              "Preserved Chesterfield photo differs from its verified bytes or belongs to two donors.",
            );
          photos.add(photo.sha256);
          photoHash = photo.sha256;
        }

        counts.accepted++;
        vehicles.push(transformChesterfieldDonor(donor, photoHash, appOrigin));
      }
    }

    for (const expected of plan.controls)
      if (seen.get(donorKey(expected))?.identity !== expected.identity)
        return yield* fail(
          "Chesterfield inventory omitted or changed an independently observed newest-car control.",
        );

    const newest = vehicles.reduce(
      (latest, v) => Math.max(latest, v.availableDate ? Date.parse(v.availableDate) : 0),
      0,
    );

    if (
      vehicles.length < 703 ||
      (plan.previousAcceptedCount !== null &&
        vehicles.length < Math.floor(plan.previousAcceptedCount / 2)) ||
      duplicateVehicles / recordsProcessed > 0.25 ||
      recordsRejected / recordsProcessed > 0.1 ||
      [...byYard.values()].some(
        (y) => y.accepted === 0 || y.rejected / (y.accepted + y.rejected) > 0.1,
      ) ||
      (newest > 0 && plan.asOfMs - newest > 30 * 86400000)
    )
      return yield* fail(
        "Chesterfield census failed its population, age, rejection or duplicate limits. Retain the previous inventory.",
      );

    return { vehicles, observedVins, recordsProcessed, recordsRejected, duplicateVehicles };
  });
}
