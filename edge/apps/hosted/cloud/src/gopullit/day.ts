import { replayGopullit } from "@junkyard-index/crawlers/gopullit-catalog";
import { GOPULLIT_LOCATIONS } from "@junkyard-index/crawlers/gopullit-yards";
import { YardName } from "@junkyard-index/inventory/yard-name";
import { Effect, Schema } from "effect";
import { sha256 } from "../native-archive/body.ts";
import { digest, uuid } from "../native-archive/contract.ts";
import type { CensusPart } from "../publication/contracts.ts";
import { conflict } from "../publication/source-policy.ts";

const time = Schema.Natural.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));
const count = Schema.Natural.check(Schema.isLessThanOrEqualTo(50_000));

const acceptance = Schema.Struct({
  source: Schema.Literal("gopullit"),
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
  runId: uuid,
  workflowRunId: Schema.String.check(Schema.isPattern(/^wrun_[A-Za-z0-9]+$/u)),
  deployment: Schema.String.check(Schema.isPattern(/^dpl_[A-Za-z0-9]+$/u)),
  revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u)),
  status: Schema.Literal("success"),
  acceptanceStatus: Schema.Literal("accepted"),
  inventoryOutcome: Schema.Literals(["published", "published_degraded"]),
  publicationSequence: Schema.Natural.check(Schema.isGreaterThan(0)),
  priorRunId: uuid,
  priorClosureSha256: digest,
  manifestSha256: digest,
  startedAt: time,
  completedAt: time,
  commitStartedAt: time,
  publishedAt: time,
  pages: count,
  recordsProcessed: count,
  recordsSkipped: count,
  vehiclesProcessed: count,
  unique: count,
  duplicates: count,
  rejected: Schema.Literal(0),
  yards: Schema.Array(
    Schema.Struct({
      code: Schema.NonEmptyString,
      accepted: count,
      donorsSha256: digest,
      metadataSha256: digest,
      updatedAt: time,
    }),
  ).check(Schema.isMinLength(4), Schema.isMaxLength(4)),
});

// Hash every canonical field, including nulls, independent of JSON object key order.
function gopullitRowDigest(rows: readonly Readonly<Record<string, string | number | null>>[]) {
  return sha256(
    JSON.stringify(
      rows.map((row) =>
        Object.keys(row)
          .sort()
          .map((key) => [key, row[key]]),
      ),
    ),
  );
}

function text(bytes: Uint8Array) {
  return Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => conflict("Go Pull-It closure contains malformed UTF-8."),
  });
}

export const prepareGopullitDay = Effect.fnUntraced(function* <E>(
  acceptedPin: string,
  acceptedBytes: Uint8Array,
  manifestBytes: Uint8Array,
  read: (receipt: { sha256: string; bytes: number }) => Effect.Effect<Uint8Array, E>,
) {
  if (
    acceptedBytes.length > 32_768 ||
    manifestBytes.length > 2_097_152 ||
    sha256(acceptedBytes) !== acceptedPin
  )
    return yield* conflict(
      "Restore the bounded Go Pull-It closure and independently pinned acceptance.",
    );

  const a = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(acceptance))(
    yield* text(acceptedBytes),
    { onExcessProperty: "error" },
  );

  if (
    sha256(manifestBytes) !== a.manifestSha256 ||
    a.priorRunId === a.runId ||
    new Date(a.startedAt).toISOString().slice(0, 10) !== a.day ||
    a.startedAt > a.completedAt ||
    a.completedAt > a.commitStartedAt ||
    a.commitStartedAt > a.publishedAt
  )
    return yield* conflict(
      "The Go Pull-It manifest or publication clocks differ from the accepted run.",
    );

  const replay = yield* replayGopullit(yield* text(manifestBytes), read);

  if (
    a.pages !== replay.pages ||
    a.recordsProcessed !== replay.processed ||
    a.recordsSkipped !== replay.skipped ||
    a.vehiclesProcessed !== replay.emitted ||
    a.unique !== replay.vehicles.length ||
    a.duplicates !== replay.emitted - a.unique
  )
    return yield* conflict("Go Pull-It catalog, connector or durable ledger counts differ.");

  const yards = [];

  for (const location of GOPULLIT_LOCATIONS) {
    const pin = a.yards.find((y) => y.code === location.code);

    if (!pin || pin.updatedAt < a.startedAt || pin.updatedAt > a.commitStartedAt)
      return yield* conflict("The Go Pull-It yard roster or its native metadata clock differs.");

    const donors = replay.vehicles
      .filter((v) => v.locationCode === pin.code)
      .sort((l, r) => (l.vin < r.vin ? -1 : l.vin > r.vin ? 1 : 0));

    const yard = {
      source: a.source,
      code: location.code,
      name: YardName.resolve({
        source: a.source,
        name: location.locationName,
        city: location.city,
      }),
      operator: "GO Pull-It",
      address: null,
      city: location.city,
      state: location.stateAbbr,
      postalCode: null,
      lat: location.lat,
      lng: location.lng,
      websiteUrl: null,
      phone: null,
      email: null,
      updatedAt: pin.updatedAt,
    };

    if (
      donors.length !== pin.accepted ||
      gopullitRowDigest(donors) !== pin.donorsSha256 ||
      gopullitRowDigest([yard]) !== pin.metadataSha256
    )
      return yield* conflict(
        "Go Pull-It donor fields or yard metadata differ from the independently accepted snapshot for " +
          pin.code +
          ".",
      );
    yards.push(yard);
  }

  const parts: CensusPart[] = [];

  for (let from = 0; from < replay.vehicles.length; from += 500) {
    const vehicles = replay.vehicles.slice(from, from + 500);
    parts.push({
      ordinal: parts.length,
      vehicles,
      observed: vehicles.map(({ vin, locationCode }) => ({ vin, locationCode })),
      yards: from === 0 ? yards : [],
      raw: vehicles.length,
      processed: vehicles.length,
      rejected: 0,
    });
  }

  // Catalog skips and repeats have no additional listing to stage.
  if (a.recordsProcessed !== a.unique)
    parts.push({
      ordinal: parts.length,
      vehicles: [],
      observed: [],
      yards: [],
      raw: a.recordsProcessed - a.unique,
      processed: a.duplicates,
      reportedDuplicates: a.duplicates,
      rejected: 0,
    });

  return { acceptance: a, parts, closureSha256: acceptedPin };
});
