import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Effect } from "effect";
import { PypDailyError, type PypVehicle, runPypDaily } from "@junkyard-index/crawlers/pyp-daily";
import { failPypClose, loadPypChain, pypHash, type ReadPypObject } from "./pyp-checkpoint-chain.ts";
import { expectedPypWorker } from "./pyp-worker-witness.ts";
import type { PypPublication } from "./pyp-publication.ts";

type Work<A> = Effect.Effect<A, PypDailyError>;

interface ClosePorts {
  publication: () => Work<PypPublication>;
  read: ReadPypObject;
  // Return the number of new native VIN identities in this page across the whole run.
  rememberVins: (vins: readonly string[]) => Work<number>;
  putManifestIfAbsent: (key: string, json: string) => Work<void>;
}

function snapshotDigest() {
  const vins = new Set<string>();
  const yards = new Set<string>();
  const hash = createHash("sha256").update('{"vehicles":[');

  return {
    page(rows: readonly PypVehicle[]) {
      const added: string[] = [];

      for (const row of rows) {
        if (vins.has(row.vin)) continue;

        if (vins.size) hash.update(",");
        // The legacy Blob serializer emits vin before source. The remaining
        // property order is the canonical native transform's field order.
        const { vin, ...rest } = row;
        hash.update(JSON.stringify({ vin, ...rest }));
        vins.add(vin);
        yards.add(row.locationCode);
        added.push(vin);
      }

      return added;
    },
    finish() {
      if (vins.size === 0) return null;
      const checks = [...yards].map((locationCode) => ({ locationCode, outcome: "fetched" }));

      return hash
        .update('],"observedVins":[],"yardChecks":')
        .update(JSON.stringify(checks))
        .update("}")
        .digest("hex");
    },
  };
}

export function closePypSource(day: string, runId: string, ports: ClosePorts) {
  return Effect.gen(function* () {
    const trusted = yield* ports.publication();
    const { links, manifest, prefix } = yield* loadPypChain(day, runId, trusted, ports.read);
    const json = JSON.stringify(manifest);
    const manifestSha256 = pypHash(json);
    const worker = expectedPypWorker(manifest, manifestSha256);
    let chunk = 0;
    let snapshot = snapshotDigest();
    let unique = 0;

    const summary = yield* runPypDaily(manifest, {
      read: (ref) =>
        ref.bytes <= 8 * 1024 * 1024
          ? ports.read(prefix + "/bodies/" + ref.sha256, ref.bytes)
          : Effect.fail(failPypClose("Claimed PYP body exceeds the native producer size limit.")),
      stageYards: (index, yards) =>
        Effect.gen(function* () {
          const codes = yards.map((yard) => yard.code).sort();

          if (index !== chunk || !isDeepStrictEqual(codes, trusted.cursor.storeCodes))
            return yield* failPypClose(
              "PYP native directory differs from the ordinary terminal cursor.",
            );
          worker.directory(index, yards);
        }),
      stagePage: (ordinal, yard, page, rows, raw) =>
        Effect.gen(function* () {
          const link = links[chunk]?.checkpoint;

          if (!link || ordinal < link.priorPages || ordinal >= link.priorPages + link.pages)
            return yield* failPypClose(
              "PYP canonical page lies outside its winning ordinary checkpoint.",
            );
          worker.page(ordinal, yard, page, raw, rows);
          unique += yield* ports.rememberVins(snapshot.page(rows));

          if (ordinal + 1 === link.priorPages + link.pages) {
            if (snapshot.finish() !== (link.snapshot?.sha256 ?? null))
              return yield* failPypClose(
                "Replayed PYP rows differ from the ordinary snapshot digest or its empty marker.",
              );
            chunk++;
            snapshot = snapshotDigest();
          }
        }),
      step: (_ordinal, work) => work,
    });

    if (chunk !== links.length || summary.pages !== trusted.pages || unique !== trusted.unique)
      return yield* failPypClose(
        "The replayed PYP chunks, pages or globally unique VINs differ from the ordinary publication.",
      );
    const current = yield* ports.publication();
    // Cleanup may meanwhile remove an ordinary snapshot prefix. Recheck every
    // immutable publication field and permit only that registered suffix change.
    const { paths: before, activeSlot: slot, ...original } = trusted;
    const { paths: after, activeSlot: finalSlot, ...latest } = current;
    const dropped = before.length - after.length;

    if (
      !isDeepStrictEqual(original, latest) ||
      (slot === null && finalSlot !== null) ||
      dropped < 0 ||
      (dropped > 0 && finalSlot !== null) ||
      after.some((path, i) => path !== before[dropped + i])
    )
      return yield* failPypClose(
        "The trusted PYP publication changed before the manifest could be committed.",
      );
    const key = prefix + "/manifest/" + manifestSha256;
    yield* ports.putManifestIfAbsent(key, json);
    const readback = yield* ports.read(key, Buffer.byteLength(json));

    if (readback.byteLength !== Buffer.byteLength(json) || pypHash(readback) !== manifestSha256)
      return yield* failPypClose(
        "Immutable PYP manifest readback differs from the independently verified close.",
      );

    return {
      ...summary,
      unique,
      manifestSha256,
      workflowRunId: trusted.workflowRunId,
      expectedWorker: worker.finish(summary),
    };
  });
}
