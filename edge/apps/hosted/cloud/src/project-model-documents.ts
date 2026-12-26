import { Vehicle } from "@junkyard-index/inventory";
import {
  type ModelYardContext,
  modelDetail,
  vehicleModelKey,
} from "@junkyard-index/inventory/model-detail";
import type { MakePages } from "@junkyard-index/inventory/make-pages";
import { Effect, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { DirectoryPublicationFailed } from "./verified-directory-yards.ts";

const vehicleRows = Schema.Array(Schema.Struct({ doc: Vehicle }));

export const projectModelDocuments = Effect.fnUntraced(function* (
  makes: typeof MakePages.Type,
  byYard: ReadonlyMap<string, typeof ModelYardContext.Type>,
  dates: ReadonlyMap<string, number | null>,
  isYardHidden: (source: string, code: string) => boolean,
) {
  const sql = yield* SqlClient.SqlClient;
  const groups = new Map<string, (typeof Vehicle.Type)[]>();

  const vehicles = sql`SELECT to_jsonb(v) AS doc FROM inventory.vehicle v
    WHERE missing_since_at IS NULL`;

  yield* Stream.runForEachArray(vehicles.stream, (batch) =>
    Effect.gen(function* () {
      const chunk = yield* Schema.decodeUnknownEffect(vehicleRows)(batch);

      for (const { doc } of chunk) {
        if (
          isYardHidden(doc.source, doc.location_code) ||
          doc.source === "upullitne" ||
          doc.source === "brandywine"
        )
          continue;
        const key = vehicleModelKey(doc);

        if (!key) continue;
        const group = groups.get(key);

        if (group) group.push(doc);
        else groups.set(key, [doc]);
      }
    }),
  );

  const pages = [];

  for (const make of makes)
    for (const entry of make.models) {
      const key = vehicleModelKey({ make: make.name, model: entry.name });
      const rows = key && groups.get(key);
      const page = rows && modelDetail(make, entry, rows, byYard, dates);

      if (!page || !key)
        return yield* new DirectoryPublicationFailed({
          message:
            "Parallel vehicles differ from the published inventory for /cars/" +
            make.slug +
            "/" +
            entry.slug +
            ". Refresh the make projection before publishing model pages.",
        });
      pages.push(page);
      groups.delete(key);
    }

  if (groups.size)
    return yield* new DirectoryPublicationFailed({
      message:
        "Parallel inventory contains models absent from the published make catalog. Refresh the make projection before publishing model pages.",
    });

  return pages;
});
