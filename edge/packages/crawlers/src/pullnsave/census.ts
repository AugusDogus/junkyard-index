import { createHash } from "node:crypto";
import { Context, Effect, Schema } from "effect";
import {
  PULLNSAVE_CHUNK_PAGES,
  PULLNSAVE_MAX_PAGES,
  PULLNSAVE_PAGE_SIZE,
  pullNSaveVehicle,
  readPullNSavePage,
  readPullNSaveSelector,
} from "./native.ts";
import { PULLNSAVE_CATALOG, PULLNSAVE_SELECTOR, pullNSaveYards } from "./yard.ts";

const selector = { url: PULLNSAVE_SELECTOR, method: "GET", body: null } as const;

const pageRequest = (pageNumber: number) => ({
  url: PULLNSAVE_CATALOG,
  method: "POST" as const,
  body: JSON.stringify({ pageNumber, pageSize: PULLNSAVE_PAGE_SIZE }),
});

type PullNSaveRequest = typeof selector | ReturnType<typeof pageRequest>;

type Vehicle = NonNullable<ReturnType<typeof pullNSaveVehicle>>;

export class InvalidPullNSaveCensus extends Schema.TaggedError<InvalidPullNSaveCensus>()(
  "InvalidPullNSaveCensus",
  { message: Schema.String },
) {}

export class PullNSaveDocuments extends Context.Service<
  PullNSaveDocuments,
  {
    read: (
      ordinal: number,
      request: PullNSaveRequest,
    ) => Effect.Effect<string, InvalidPullNSaveCensus>;
    finish: (documents: number) => Effect.Effect<void, InvalidPullNSaveCensus>;
  }
>()("@junkyard-index/PullNSaveDocuments") {}

const fail = (message: string) => new InvalidPullNSaveCensus({ message });

const locations = new Map<number, (typeof pullNSaveYards)[number]>(
  pullNSaveYards.map((entry) => [entry.store, entry]),
);

const reviewed = [...locations.keys()].sort((a, b) => a - b);

/** Consume the winning ordinary cursor, including the selector opened before each ten-page chunk. */
export const runPullNSaveCensus = Effect.fnUntraced(function* () {
  const source = yield* PullNSaveDocuments;
  const vehicles = new Map<string, Vehicle>();
  const populated = new Set<string>();
  const pageDigests = new Set<string>();
  const excludedByStore = new Map<number, number>();

  const accounting = {
    recordsProcessed: 0,
    recordsExcluded: 0,
    recordsRejected: 0,
    duplicateVehicles: 0,
  };

  let documents = 0;
  let selectors = 0;

  const read = <A>(request: PullNSaveRequest, label: string, parse: (raw: string) => A) =>
    source.read(documents++, request).pipe(
      Effect.flatMap((raw) =>
        Effect.try({
          try: () => parse(raw),
          catch: (cause) =>
            fail(`${label}: ${cause instanceof Error ? cause.message : "invalid native document"}`),
        }),
      ),
    );

  for (let page = 1; page <= PULLNSAVE_MAX_PAGES; page++) {
    if ((page - 1) % PULLNSAVE_CHUNK_PAGES === 0) {
      const listed = yield* read(
        selector,
        `Public selector before page ${page}`,
        readPullNSaveSelector,
      );

      if (listed.length !== reviewed.length || reviewed.some((id, i) => id !== listed[i]))
        return yield* fail(
          `Pull-N-Save public selector lists stores ${listed.join(", ")}, expected ${reviewed.join(", ")}. Verify the current physical yard roster before publishing.`,
        );
      selectors++;
    }

    const records = yield* read(pageRequest(page), `Catalog page ${page}`, (raw) => {
      const digest = createHash("sha256").update(raw).digest("hex");

      if (pageDigests.has(digest)) throw new Error("Response bytes repeat an earlier page.");
      const rows = readPullNSavePage(raw);
      pageDigests.add(digest);

      return rows;
    });

    accounting.recordsProcessed += records.length;

    for (const row of records) {
      const location = locations.get(row.astStoreNumber);

      if (!location) {
        accounting.recordsExcluded++;
        excludedByStore.set(row.astStoreNumber, (excludedByStore.get(row.astStoreNumber) ?? 0) + 1);
        continue;
      }

      const donor = pullNSaveVehicle(row, location);

      if (!donor) {
        accounting.recordsRejected++;
        continue;
      }

      if (vehicles.has(donor.vin)) {
        accounting.duplicateVehicles++;
        continue;
      }

      vehicles.set(donor.vin, donor);
      populated.add(donor.locationCode);
    }

    if (records.length < PULLNSAVE_PAGE_SIZE) {
      yield* source.finish(documents);

      if (populated.size !== locations.size)
        return yield* fail(
          "One or more reviewed Pull-N-Save yards have no publishable inventory. Verify the full catalog before publishing.",
        );

      return {
        vehicles: [...vehicles.values()],
        yards: pullNSaveYards.map(({ yard }) => yard),
        accounting,
        excludedByStore: [...excludedByStore].sort(([a], [b]) => a - b),
        pages: page,
        selectors,
        documents,
      };
    }
  }

  return yield* fail(
    `Pull-N-Save catalog exceeds ${PULLNSAVE_MAX_PAGES} pages without a terminal response.`,
  );
});
