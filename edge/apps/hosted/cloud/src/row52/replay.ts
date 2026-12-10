import { Effect } from "effect";
import { acquireRow52Chunk } from "./acquisition.ts";
import type { CensusVehicle } from "../publication/contracts.ts";
import { archivePolicy } from "../native-archive/policy.ts";
import { provenance } from "../native-archive/contract.ts";
import { readNativeArchive } from "../native-archive/read.ts";
import type { NativeArchive } from "../native-archive/body.ts";
import {
  emptyRequestSha256,
  refuse,
  sha256,
  sameCursor,
  type Row52Checkpoint,
  type Row52Read,
} from "./closure.ts";

export function nativeDocument<E>(
  bucket: Pick<NativeArchive<E>, "readIfSize">,
  chunk: Row52Checkpoint,
  doc: Row52Read,
) {
  return Effect.gen(function* () {
    const attempt = {
      source: "row52" as const,
      day: chunk.day,
      stack: doc.stack,
      runId: chunk.runId,
      attemptId: doc.attemptId,
      url: doc.url,
      method: "GET" as const,
      localYards: doc.localYards,
      requestBodySha256: emptyRequestSha256,
      logicalKeySha256: doc.logicalKeySha256,
    };

    if (!archivePolicy(attempt))
      return yield* refuse("Row52 checkpoint names an unsupported native route.");

    const read = yield* readNativeArchive(
      doc.mode === "admitted"
        ? { kind: "admitted", attempt }
        : { kind: "observed", identity: provenance(attempt) },
      bucket,
    );

    if (
      read.kind !== "document" ||
      read.bytes.length !== doc.bytes ||
      read.sha256 !== doc.sha256 ||
      ("receivedAt" in read
        ? read.receivedAt !== doc.receivedAt
        : Date.parse(read.admittedAt) > doc.receivedAt ||
          Date.parse(read.finishedAt) < doc.receivedAt)
    )
      return yield* refuse(
        "Row52 document size, time or digest differs from its physical receipt.",
      );

    return read.bytes;
  });
}

export function replayCheckpoint<E, R>(
  chunk: Row52Checkpoint,
  load: (doc: Row52Read) => Effect.Effect<Uint8Array, E, R>,
  partOffset: number,
) {
  return Effect.gen(function* () {
    let index = 0;

    const replay = yield* acquireRow52Chunk(
      chunk.before,
      chunk.excludedLocationIds,
      chunk.pages,
      partOffset,
      (request) =>
        Effect.gen(function* () {
          const doc = chunk.documents[index++];

          if (
            !doc ||
            doc.kind !== request.kind ||
            doc.localYards.join(",") !== request.localYards.join(",")
          )
            return yield* refuse(
              "Row52 checkpoint is missing the requested document or yard group.",
            );

          const url = new URL(doc.url);
          const expected = new URL(request.url);
          const q = url.searchParams;

          if (
            (doc.kind === "directory"
              ? !url.pathname.startsWith("/odata/Locations/")
              : url.pathname !== expected.pathname) ||
            Number(q.get("$skip") ?? "0") !== Number(expected.searchParams.get("$skip")) ||
            q.has("$count") !== expected.searchParams.has("$count") ||
            (doc.kind === "vehicles" && q.get("$filter") !== expected.searchParams.get("$filter"))
          )
            return yield* refuse(
              "Row52 document order, group or offset differs from the ordinary cursor.",
            );
          const raw = yield* load(doc);

          if (raw.length !== doc.bytes || sha256(raw) !== doc.sha256)
            return yield* refuse("Row52 archived bytes differ from the checkpoint.");

          return raw;
        }),
    );

    const uniqueVehicles = new Map<string, CensusVehicle>();
    let processed = 0;

    for (const part of replay.parts) {
      processed += part.processed;

      for (const v of part.vehicles) if (!uniqueVehicles.has(v.vin)) uniqueVehicles.set(v.vin, v);
    }

    if (
      index !== chunk.documents.length ||
      !sameCursor(replay.after, chunk.after) ||
      replay.pages !== chunk.pages ||
      processed !== chunk.processed ||
      uniqueVehicles.size !== chunk.unique ||
      chunk.rejected !== 0 ||
      processed - uniqueVehicles.size !== chunk.duplicates ||
      sha256(JSON.stringify([...uniqueVehicles.values()])) !== chunk.snapshotSha256 ||
      chunk.yards.length !== replay.yards.length ||
      !replay.yards.every((y) => chunk.yards.includes(y.code)) ||
      (chunk.status === "complete") !== replay.complete
    )
      return yield* refuse(
        "Row52 replay differs from the ordinary inventory, directory, counters or next cursor.",
      );

    return replay.parts;
  });
}
