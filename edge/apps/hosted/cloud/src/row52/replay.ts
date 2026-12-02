import {
  Row52DirectoryPage,
  Row52VehiclePage,
  type Row52Location,
} from "@junkyard-index/crawlers/row52-native";
import { row52Catalog, row52Vehicle } from "@junkyard-index/crawlers/row52-catalog";
import { Effect, Schema } from "effect";
import type { CensusPart, CensusVehicle } from "../publication/contracts.ts";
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
  type Row52Cursor,
  type Row52Read,
} from "./closure.ts";

const text = new TextDecoder("utf-8", { fatal: true });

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
    const locations: Row52Location[] = [];
    const uniqueVehicles = new Map<string, CensusVehicle>();
    const parts: CensusPart[] = [];

    let directoryDone = false,
      directoryTotal: number | undefined;

    let catalog: ReturnType<typeof row52Catalog> | undefined;
    let before: Row52Cursor = chunk.before;
    let groupTotal: number | undefined;

    let processed = 0,
      pages = 0;

    for (const doc of chunk.documents) {
      const raw = yield* load(doc);

      if (raw.length !== doc.bytes || sha256(raw) !== doc.sha256)
        return yield* refuse("Row52 archived bytes differ from the checkpoint.");

      const body = yield* Effect.try({
        try: () => text.decode(raw),
        catch: () => refuse("Invalid native Row52 JSON."),
      });

      const u = new URL(doc.url),
        q = u.searchParams;

      if (!directoryDone) {
        const page = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Row52DirectoryPage))(
          body,
        );

        if (
          doc.kind !== "directory" ||
          doc.localYards.length ||
          !u.pathname.startsWith("/odata/Locations/") ||
          Number(q.get("$skip") ?? "0") !== locations.length ||
          q.has("$count") !== (locations.length === 0)
        )
          return yield* refuse("Row52 directory pagination is incomplete or out of order.");
        directoryTotal ??= page["@odata.count"];
        locations.push(...page.value);
        directoryDone =
          page.value.length < 100 ||
          (directoryTotal !== undefined && locations.length >= directoryTotal);

        if (directoryDone) catalog = row52Catalog(locations, chunk.excludedLocationIds);
        continue;
      }

      if (!catalog || doc.kind !== "vehicles" || u.pathname !== "/odata/Vehicles")
        return yield* refuse("Unexpected document after the Row52 directory.");

      const ids = before.locationIds.length
        ? before.locationIds
        : [...catalog.locations.keys()].filter((id) => id > before.afterLocationId).slice(0, 19);

      const skip = before.skip;

      const filter =
        "isActive eq true and (" + ids.map((id) => "locationId eq " + id).join(" or ") + ")";

      if (
        !ids.length ||
        q.get("$filter") !== filter ||
        Number(q.get("$skip")) !== skip ||
        q.has("$count") !== (pages === 0 || skip === 0) ||
        doc.localYards.join(",") !== ids.map(String).sort().join(",")
      )
        return yield* refuse(
          "Row52 group, request membership or offset differs from the ordinary cursor.",
        );
      const page = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Row52VehiclePage))(body);
      groupTotal ??= page["@odata.count"];
      const vehicles: CensusVehicle[] = [];

      for (const row of page.value) {
        if (!ids.includes(row.locationId))
          return yield* refuse("A Row52 donor belongs to a yard outside its request.");
        const v = row52Vehicle(row, catalog.locations);

        if (!v) continue;
        vehicles.push(v);

        if (!uniqueVehicles.has(v.vin)) uniqueVehicles.set(v.vin, v);
      }

      parts.push({
        ordinal: partOffset + parts.length,
        vehicles,
        observed: vehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
        yards: pages === 0 ? catalog.yards : [],
        raw: page.value.length,
        processed: vehicles.length,
        rejected: 0,
      });
      processed += vehicles.length;
      pages++;

      if (page.value.length < 1000 || (groupTotal !== undefined && skip + 1000 >= groupTotal)) {
        before = { afterLocationId: Math.max(...ids), locationIds: [], skip: 0 };
        groupTotal = undefined;
      } else
        before = { afterLocationId: before.afterLocationId, locationIds: ids, skip: skip + 1000 };
    }

    if (
      !catalog ||
      !sameCursor(before, chunk.after) ||
      pages !== chunk.pages ||
      processed !== chunk.processed ||
      uniqueVehicles.size !== chunk.unique ||
      chunk.rejected !== 0 ||
      processed - uniqueVehicles.size !== chunk.duplicates ||
      sha256(JSON.stringify([...uniqueVehicles.values()])) !== chunk.snapshotSha256 ||
      chunk.yards.length !== catalog.yards.length ||
      !catalog.yards.every((y) => chunk.yards.includes(y.code)) ||
      (chunk.status === "complete") !==
        (!before.locationIds.length &&
          ![...catalog.locations.keys()].some((id) => id > before.afterLocationId))
    )
      return yield* refuse(
        "Row52 replay differs from the ordinary inventory, directory, counters or next cursor.",
      );

    if (parts.length === 0)
      parts.push({
        ordinal: partOffset,
        vehicles: [],
        observed: [],
        yards: catalog.yards,
        raw: 0,
        processed: 0,
        rejected: 0,
      });

    return parts;
  });
}
