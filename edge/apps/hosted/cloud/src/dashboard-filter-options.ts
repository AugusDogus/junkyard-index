import { VehicleSpecs } from "@junkyard-index/inventory/vehicle-specs";
import { Effect } from "effect";
import { YardSnapshotFormat } from "./yard-snapshots/format.ts";
import { readDecoded, type SnapshotReader } from "./yard-snapshots/reader.ts";

/** The choices the paid filters offer. The yard sync keeps the lists that depend on the inventory. */
export const dashboardFilterOptions = Effect.fnUntraced(function* (snapshots: SnapshotReader) {
  const { filtersKey, decodeFilters } = YardSnapshotFormat;

  const { makes, colors, states, yards, sources } = yield* readDecoded(
    snapshots,
    filtersKey,
    decodeFilters,
  );

  return {
    makes,
    colors,
    states,
    yards,
    sources,
    drivetrains: [...VehicleSpecs.drivetrains],
    transmissions: [...VehicleSpecs.transmissions],
    engines: [...VehicleSpecs.engineSpecs],
    trims: [...VehicleSpecs.popularTrims],
  };
});
