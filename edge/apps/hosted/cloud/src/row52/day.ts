import { Effect, Schema } from "effect";
import { Row52Traffic, verifyTraffic } from "./traffic.ts";
import { CensusPlan } from "../publication/contracts.ts";
import { SqlClient } from "effect/sql";
import {
  DayHead,
  Row52Checkpoint,
  Row52Manifest,
  refuse,
  sha256,
  verifyCheckpoint,
  verifyManifest,
  type Row52Cursor,
  type Row52Read,
} from "./closure.ts";
import { nativeDocument, replayCheckpoint } from "./replay.ts";
import type { NativeArchive } from "../native-archive/body.ts";
import {
  censusPartDigest,
  openSourceCensus,
  stageSourceCensusPart,
  publishSourceCensus,
  previousSourceCensus,
} from "../publication/source.ts";

// Anchors are supplied by the private day-close runner from the accepted Turso
// source run and its guarded terminal cursor. Orphaned sidecars never select a run.
export function publishRow52Day<E, F>(
  head: typeof DayHead.Type,
  manifestBytes: Uint8Array,
  winningTail: { sha256: string; ordinal: number },
  trafficBytes: Uint8Array,
  readChunk: (sha: string) => Effect.Effect<Uint8Array, E>,
  bucket: Pick<NativeArchive<F>, "readIfSize">,
) {
  return Effect.gen(function* () {
    const decode = (bytes: Uint8Array) =>
      Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        catch: () => refuse("Invalid Row52 closure JSON."),
      });

    if (!Schema.is(DayHead)(head) || sha256(manifestBytes) !== head.manifestSha256)
      return yield* refuse("The day head does not authenticate the accepted Row52 manifest.");

    const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Row52Manifest))(
      yield* decode(manifestBytes),
    );

    yield* verifyManifest(head, manifest);

    if (
      manifest.chunks.at(-1) !== winningTail.sha256 ||
      manifest.chunks.length !== winningTail.ordinal + 1
    )
      return yield* refuse("The last chunk differs from the accepted Turso cursor.");

    const identity = {
      source: head.source,
      day: head.day,
      runId: head.runId,
      closureSha256: head.manifestSha256,
    };

    if (sha256(trafficBytes) !== manifest.trafficSha256)
      return yield* refuse(
        "The Row52 dispatch window differs from its independently pinned export.",
      );

    const traffic = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Row52Traffic))(
      yield* decode(trafficBytes),
    );

    const sql = yield* SqlClient.SqlClient;

    const [clock] = yield* sql<{
      now: number;
    }>`SELECT floor(extract(epoch FROM clock_timestamp())*1000)::float8 AS now`;

    if (
      !clock ||
      Math.max(traffic.baseline.closedAt, traffic.ordinary.closedAt, manifest.publishedAt) >
        clock.now
    )
      return yield* refuse("The Row52 ordinary publication or dispatch window has not closed.");
    const reads: Row52Read[] = [];
    const parts: string[] = [];
    const owners = new Map<string, string>();
    const roster = new Set<string>();

    let raw = 0,
      processed = 0,
      pages = 0;

    function visit(stage: boolean) {
      return Effect.gen(function* () {
        const attempts = new Set<string>();
        let position: Row52Cursor = { afterLocationId: 0, locationIds: [], skip: 0 };
        let ordinal = 0;

        for (const [index, pin] of manifest.chunks.entries()) {
          const bytes = yield* readChunk(pin);

          if (sha256(bytes) !== pin)
            return yield* refuse("A retained Row52 checkpoint differs from its pinned digest.");

          const chunk = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Row52Checkpoint))(
            yield* decode(bytes),
          );

          yield* verifyCheckpoint(manifest, chunk, index, position);

          for (const d of chunk.documents) {
            if (attempts.has(d.attemptId))
              return yield* refuse(
                "A physical Row52 response is reused by another winning checkpoint.",
              );
            attempts.add(d.attemptId);

            if (!stage) reads.push(d);
          }

          const normalized = yield* replayCheckpoint(
            chunk,
            (doc) => nativeDocument(bucket, chunk, doc),
            ordinal,
          );

          for (const part of normalized) {
            if (stage) {
              yield* stageSourceCensusPart(identity, part);
            } else {
              parts.push(censusPartDigest(part));
              raw += part.raw;
              processed += part.processed;

              for (const y of part.yards) roster.add(y.code);

              for (const v of part.vehicles)
                if (!owners.has(v.vin)) owners.set(v.vin, v.locationCode);
            }

            ordinal++;
          }

          if (!stage) pages += chunk.pages;
          position = chunk.after;
        }
      });
    }

    yield* visit(false);
    const byYard = new Map<string, string[]>();

    for (const [vin, code] of owners) {
      const vs = byYard.get(code) ?? [];
      vs.push(vin);
      byYard.set(code, vs);
    }

    yield* verifyTraffic(head.day, traffic, reads, [...roster]);
    const totals = manifest.counts;

    if (
      pages !== totals.pages ||
      processed !== totals.processed ||
      owners.size !== totals.unique ||
      totals.rejected !== 0 ||
      processed - owners.size !== totals.duplicates ||
      manifest.yards.filter((y) => y.disposition === "accepted").length !== roster.size
    )
      return yield* refuse("Row52 source totals differ from the accepted ordinary census.");

    for (const y of manifest.yards) {
      const vs = byYard.get(y.code) ?? [];

      if (
        (y.disposition === "accepted") !== roster.has(y.code) ||
        (y.disposition === "accepted" &&
          (vs.length !== y.accepted || sha256(JSON.stringify(vs.sort())) !== y.presentVinSha256))
      )
        return yield* refuse("Row52 yard ownership differs from the accepted ordinary census.");
    }

    const [first, ...rest] = parts;

    if (first === undefined) return yield* refuse("Row52 has no part digest.");

    const plan = {
      ...identity,
      startedAt: manifest.startedAt,
      ordinaryClock: {
        commitStartedAt: manifest.commitStartedAt,
        publishedAt: manifest.publishedAt,
      },
      priorAccepted: manifest.prior.accepted,
      parts: [first, ...rest] as const,
      yards: manifest.yards.map(({ code, disposition }) => ({ code, disposition })),
      expected: { raw, processed, rejected: 0, unique: owners.size },
    };

    const commit = sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SELECT pg_advisory_xact_lock(hashtext('inventory.source_census'),hashtext('row52'))`;
        const prior = yield* previousSourceCensus("row52");

        if (
          prior.runId !== head.runId &&
          (prior.runId !== manifest.prior.runId || prior.publishedAt !== manifest.prior.publishedAt)
        )
          return yield* refuse(
            "Row52 prior publication identity differs from the authenticated ordinary baseline.",
          );
        const result = yield* publishSourceCensus(identity);

        const published = yield* sql<{
          vin: string;
          code: string;
        }>`SELECT vin,location_code AS code FROM inventory.vehicle WHERE source='row52' AND missing_since_at IS NULL AND coalesce(missing_run_count,0)=0`;

        const membership = new Map<string, string[]>();

        for (const v of published) {
          const list = membership.get(v.code) ?? [];
          list.push(v.vin);
          membership.set(v.code, list);
        }

        for (const yard of manifest.yards) {
          const vs = membership.get(yard.code) ?? [];

          if (
            vs.length !== yard.accepted ||
            sha256(JSON.stringify(vs.sort())) !== yard.presentVinSha256
          )
            return yield* refuse(
              "Committed Row52 yard membership would disagree with the accepted ordinary publication.",
            );
        }

        return result;
      }),
    );

    yield* openSourceCensus(yield* Schema.decodeUnknownEffect(CensusPlan)(plan));
    yield* visit(true);

    return yield* commit;
  });
}
