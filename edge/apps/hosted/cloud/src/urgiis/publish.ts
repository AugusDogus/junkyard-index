import { readUrgiisCensus } from "@junkyard-index/crawlers/urgiis-census";
import { urgiisSnapshot } from "@junkyard-index/crawlers/urgiis-snapshot";
import { URGIIS_TENANTS, type UrgiisTenant } from "@junkyard-index/crawlers/urgiis-tenant";
import { Effect, Result, Schema } from "effect";
import { CensusPlan, type CensusPart } from "../publication/contracts.ts";
import {
  censusPartDigest,
  openSourceCensus,
  publishSourceCensus,
  readSourceCensusPlan,
  scopedSourcePrior,
  stageSourceCensusPart,
} from "../publication/source.ts";
import { conflict } from "../publication/source-policy.ts";
import { archiveDocuments, UrgiisManifest } from "./archive.ts";

type Snapshot = Effect.Success<ReturnType<typeof urgiisSnapshot>>;

function* yardParts(snapshot: Snapshot, ordinal: number): Generator<CensusPart> {
  const a = snapshot.accounting;
  const locationCode = snapshot.yard.code;

  for (let start = 0; start < snapshot.vehicles.length; start += 1000) {
    const vehicles = snapshot.vehicles.slice(start, start + 1000);
    const observed = vehicles.map(({ vin }) => ({ vin, locationCode }));
    const first = start === 0;

    if (first) for (const vin of snapshot.observedVins) observed.push({ vin, locationCode });
    const processed = vehicles.length + (first ? a.recordsRejected + a.duplicateVehicles : 0);
    yield {
      ordinal: ordinal++,
      vehicles,
      observed,
      yards: first ? [snapshot.yard] : [],
      processed,
      raw: processed + (first ? a.recordsExcluded : 0),
      rejected: first ? a.recordsRejected : 0,
      reportedDuplicates: first ? a.duplicateVehicles : 0,
    };
  }
}

type ArchiveEntry = (typeof UrgiisManifest.Type)["tenants"][number];

type OpenArchive = (code: UrgiisTenant["code"]) => AsyncIterable<Uint8Array>;

const replay = Effect.fnUntraced(function* (
  tenant: UrgiisTenant,
  entry: ArchiveEntry,
  open: OpenArchive,
  budget: { requests: number; bytes: number },
) {
  const documents = archiveDocuments(() => open(tenant.code), budget, entry);

  const next = async () => {
    const row = await documents.next();

    return row.done ? undefined : row.value;
  };

  return yield* Effect.gen(function* () {
    const captured = yield* Effect.result(readUrgiisCensus(tenant, next));

    if (Result.isFailure(captured)) {
      if (captured.failure.reason !== "capped-model") return yield* captured.failure;
      // The first capped response proves a hold. Authenticate the rest of this
      // archive before allowing sibling yards into the source transaction.
      yield* Effect.tryPromise({
        try: async () => {
          for await (const _document of documents) {
            /* drain */
          }
        },
        catch: () => conflict("Cannot verify the held URG archive for " + tenant.code),
      });

      return null;
    }

    return yield* urgiisSnapshot(tenant, captured.success.pages, captured.success.arrivals, null);
  }).pipe(Effect.ensuring(Effect.promise(() => documents.return(undefined))));
});

// The caller supplies the manifest digest from the trusted run closure. Raw
// archive storage is injected so this path has no provider transport.
export const publishUrgiisArchive = Effect.fnUntraced(function* (
  manifestJson: string,
  closureSha256: string,
  open: OpenArchive,
) {
  const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(UrgiisManifest))(
    manifestJson,
    {
      onExcessProperty: "error",
    },
  );

  const tenants = Object.values(URGIIS_TENANTS);

  if (
    censusPartDigest(manifest) !== closureSha256 ||
    manifest.tenants.length !== tenants.length ||
    tenants.some((tenant, i) => manifest.tenants[i]?.code !== tenant.code)
  )
    return yield* conflict(
      "The URG closure digest or ordered tenant roster differs from the sealed run.",
    );

  const { source, day, runId, startedAt } = manifest;
  const identity = { source, day, runId, closureSha256 };
  const hashes: string[] = [];
  const yards: CensusPlan["yards"][number][] = [];
  const unique = new Set<string>();

  const accepted: {
    tenant: UrgiisTenant;
    entry: ArchiveEntry;
  }[] = [];

  const expected = { raw: 0, processed: 0, rejected: 0, reportedDuplicates: 0 };

  const budget = { requests: 0, bytes: 0 };

  // Keep only VINs and part hashes across the source pass. Each raw archive is
  // immutable and can be reopened locally for staging one yard at a time.
  for (const [i, entry] of manifest.tenants.entries()) {
    const tenant = tenants[i];

    if (!tenant) return yield* conflict("Unknown URG tenant in the source closure.");
    const snapshot = yield* replay(tenant, entry, open, budget);
    yards.push({ code: tenant.yard.code, disposition: snapshot ? "accepted" : "preserved" });

    if (!snapshot) continue;
    accepted.push({ tenant, entry });

    for (const part of yardParts(snapshot, hashes.length)) {
      hashes.push(censusPartDigest(part));
      expected.raw += part.raw;
      expected.processed += part.processed;
      expected.rejected += part.rejected;
      expected.reportedDuplicates += part.reportedDuplicates ?? 0;

      for (const vehicle of part.vehicles) unique.add(vehicle.vin);
    }
  }

  if (!hashes.length) return yield* conflict("No complete URG yard can publish this census.");
  const roster = yield* Schema.decodeUnknownEffect(CensusPlan.fields.yards)(yards);
  const existing = yield* readSourceCensusPlan(identity);
  const priorAccepted = existing?.priorAccepted ?? (yield* scopedSourcePrior(source, roster));

  const plan = yield* Schema.decodeUnknownEffect(CensusPlan)({
    ...identity,
    startedAt,
    expected: { ...expected, unique: unique.size },
    yards: roster,
    priorAccepted,
    parts: hashes,
  });

  yield* openSourceCensus(plan);

  const stageBudget = { requests: 0, bytes: 0 };
  let ordinal = 0;

  for (const { tenant, entry } of accepted) {
    const snapshot = yield* replay(tenant, entry, open, stageBudget);

    if (!snapshot)
      return yield* conflict("A previously accepted URG archive changed during staging.");

    for (const part of yardParts(snapshot, ordinal)) {
      yield* stageSourceCensusPart(identity, part);
      ordinal++;
    }
  }

  return yield* publishSourceCensus(identity);
});
