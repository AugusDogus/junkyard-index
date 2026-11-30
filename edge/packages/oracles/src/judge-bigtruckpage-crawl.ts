import {
  BigTruckDocuments,
  TruckCheckpoint,
  TruckReceiptUnavailable,
  initialTruckCheckpoint,
  runTruckChunk,
} from "@junkyard-index/crawlers/bigtruckpage-census";
import { Effect, Predicate, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { loadTruckArchive, readTruckJson } from "./bigtruckpage-archive.ts";
import { CaptureFailed } from "./private-capture.ts";

const object = Schema.Record(Schema.String, Schema.Json);

const Golden = Schema.Struct({
  revision: Schema.Literal("564e6ffc2515cf14820ade8c9c727e0bf88ec004"),
  vehicles: Schema.Array(object),
  yards: Schema.Array(object),
  observedVins: Schema.Array(Schema.String),
  accounting: object,
  chunks: Schema.Array(object),
  canonicalMakes: Schema.Array(
    Schema.Struct({ listing: Schema.String, native: Schema.String, canonical: Schema.String }),
  ),
});

type Document = { url: string; html: string; bytes: number };

function replay(documents: readonly Document[], previousAcceptedCount: number | null) {
  return Effect.gen(function* () {
    let reads = 0;
    let cursor: typeof TruckCheckpoint.Type = initialTruckCheckpoint;
    const chunks = [];

    for (;;) {
      const before = reads;

      const result = yield* runTruckChunk({ cursor, maxUnits: 2, previousAcceptedCount }).pipe(
        Effect.provideService(BigTruckDocuments, {
          read: (ordinal, url) => {
            const doc = documents[ordinal];

            if (reads !== ordinal || !doc || doc.url !== url)
              return Effect.fail(
                new TruckReceiptUnavailable({
                  ordinal,
                  url,
                  message: "Missing original native document at the required census step.",
                }),
              );
            reads++;

            return Effect.succeed(doc.html);
          },
        }),
      );

      chunks.push({
        status: result.status,
        phase: result.status === "complete" ? "complete" : result.cursor.phase,
        documents: reads - before,
      });

      if (result.status === "complete") return { census: result.census, chunks, reads };
      cursor = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(TruckCheckpoint))(
        JSON.stringify(result.cursor),
      );
    }
  });
}

await Effect.runPromise(
  Effect.gen(function* () {
    const [root, goldenPath] = process.argv.slice(2);

    if (!root || !goldenPath)
      return yield* new CaptureFailed({
        message: "Pass the private coverage directory and its pinned legacy connector golden.",
      });
    const archive = yield* loadTruckArchive(root);
    const golden = yield* readTruckJson(goldenPath, Golden);
    const { census, chunks, reads } = yield* replay(archive.documents, null);
    const fail = (message: string) => new CaptureFailed({ message });

    if (
      reads !== 7 ||
      !isDeepStrictEqual(chunks, golden.chunks) ||
      !isDeepStrictEqual(census.accounting, golden.accounting) ||
      !isDeepStrictEqual(census.observedVins, golden.observedVins) ||
      !isDeepStrictEqual(census.vehicles, golden.vehicles) ||
      !isDeepStrictEqual(census.yards, golden.yards)
    )
      return yield* fail(
        "Candidate differs from the pinned legacy connector's ordered vehicles, yard, VIN protection, accounting or checkpoints.",
      );
    const changes = [];
    let fields = 0;

    const rows = Array.from({ length: census.accounting.recordsProcessed }, (_, i) => i + 1).filter(
      (row) => !archive.rejects.some((r) => r.row === row),
    );

    for (const [index, record] of archive.native.records.entries()) {
      const { nativeListingId, nativeRow, nativeSellerRoute, ...native } = record;
      const mapping = golden.canonicalMakes[index];

      if (
        !mapping ||
        mapping.listing !== nativeListingId ||
        mapping.native !== native.make ||
        nativeRow !== rows[index] ||
        nativeSellerRoute !== "/sellers/misiuk-motors-llc" ||
        !String(native.detailsUrl).endsWith("-" + mapping.listing)
      )
        return yield* fail(
          "Native BigTruckPage listing identity disagrees with the pinned make mapping.",
        );

      if (mapping.native !== mapping.canonical) changes.push(mapping);

      const expected = {
        ...native,
        make: mapping.canonical,
        source: "bigtruckpage",
        locationCode: "misiuk-motors-llc",
      };

      if (!isDeepStrictEqual(expected, census.vehicles[index]))
        return yield* fail("BigTruckPage field mismatch at native listing " + mapping.listing);
      fields += Object.keys(expected).length;
    }

    const rejects = census.rejections.map((r) => ({
      row: r.row,
      nativeListingId: /-(\d+)$/.exec(r.url)?.[1],
      inventoryVin: r.vin,
      canonical: null,
    }));

    const tuple = archive.manifest.nativePhysicalTuple,
      yard = census.yards[0];

    if (
      fields !== 1200 ||
      golden.canonicalMakes.length !== 48 ||
      !isDeepStrictEqual(changes, [
        { listing: "359048", native: "Ic Bus", canonical: "IC Corporation" },
      ]) ||
      !isDeepStrictEqual(rejects, archive.rejects) ||
      !isDeepStrictEqual(census.observedVins, archive.rejects.map((r) => r.inventoryVin).sort()) ||
      !yard ||
      tuple.name !== yard.name ||
      tuple.address !== [yard.address, yard.city, yard.state, yard.postalCode].join(" ") ||
      tuple.phone.replace(/\D/g, "") !== yard.phone ||
      tuple.matchedThirdPartyBusinessPoint.latitude !== yard.lat ||
      tuple.matchedThirdPartyBusinessPoint.longitude !== yard.lng
    )
      return yield* fail(
        "BigTruckPage historical make labels, rejected listings or independently verified physical yard differ.",
      );

    // Modify only verified in-memory bodies. Each closing page must agree with the opening census.
    for (const mutate of [
      (html: string) => html + " ",
      (html: string) => html.replace("50<!-- --> donor trucks", "51<!-- --> donor trucks"),
      (html: string) => html.replaceAll("1FUBCYD25KHLL0157", "1FUBCYD25KHLL0158"),
    ]) {
      const changed = archive.documents.map((doc, i) =>
        i === 4 ? { ...doc, html: mutate(doc.html) } : doc,
      );

      const closing = yield* replay(changed, null).pipe(Effect.flip);

      if (
        !Predicate.isTagged(closing, "RejectedTruckCensus") ||
        !closing.message.includes("closing page 1 differs")
      )
        return yield* fail(
          "An altered closing fingerprint, total or VIN escaped the BigTruckPage closure check.",
        );
    }

    const wrongPage = archive.documents.map((doc, i) =>
      i === 4
        ? { ...doc, html: doc.html.replace("Page <!-- -->1<!-- -->/", "Page <!-- -->2<!-- -->/") }
        : doc,
    );

    const pagination = yield* replay(wrongPage, null).pipe(Effect.flip);
    const missing = yield* replay(archive.documents.slice(0, -1), null).pipe(Effect.flip);
    const floor = yield* replay(archive.documents, 100).pipe(Effect.flip);

    if (
      !Predicate.isTagged(pagination, "InvalidBigTruckDocument") ||
      !pagination.message.includes("requested page is unverified") ||
      !Predicate.isTagged(missing, "TruckReceiptUnavailable") ||
      missing.ordinal !== 6 ||
      !Predicate.isTagged(floor, "RejectedTruckCensus") ||
      !floor.message.includes("prior count 100")
    )
      return yield* fail(
        "An adverse BigTruckPage pagination, terminal-page or prior-count control failed for an unexpected reason.",
      );
    yield* Effect.logInfo("BigTruckPage production archive matched", {
      documents: reads,
      bytes: archive.documents.reduce((n, d) => n + d.bytes, 0),
      chunks: chunks.map((c) => c.documents),
      ...census.accounting,
      vehicles: census.vehicles.length,
      fields,
      yards: census.yards.length,
      protectedVins: census.observedVins.length,
      historicalMakeLabelChanges: changes.length,
      closureControls: 5,
      priorCountControls: 1,
    });
  }),
);
