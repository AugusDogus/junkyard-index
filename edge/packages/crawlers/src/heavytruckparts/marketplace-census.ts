import { Effect } from "effect";
import { checkTruckCensus, InvalidTruckCensus } from "./failure.ts";
import { parseHtpCatalog, parseHtpStore, parseHtpYearFill } from "./marketplace-pages.ts";
import { htpRoster, htpYearPlan, type HtpPage, type HtpYearPage } from "./marketplace-roster.ts";
import { htpSupplierSnapshot } from "./marketplace-snapshot.ts";
import {
  HTP_SUPPLIERS,
  htpCatalogUrl,
  htpStoreUrl,
  htpYearMakeUrl,
  htpYearUrl,
} from "./marketplace-yards.ts";

export function readMarketplaceCensus(
  read: (url: string) => Effect.Effect<string, InvalidTruckCensus>,
  startedAt: number,
) {
  return Effect.gen(function* () {
    const vehicles = new Map<string, ReturnType<typeof htpSupplierSnapshot>["vehicles"][number]>();
    const presence = new Map<string, Set<string>>();

    const accounting = {
      recordsProcessed: 0,
      recordsRejected: 0,
      recordsExcluded: 0,
      duplicateVehicles: 0,
    };

    const year = new Date(startedAt).getUTCFullYear();

    for (const supplier of HTP_SUPPLIERS) {
      const opening = yield* read(htpStoreUrl(supplier));
      const total = yield* checkTruckCensus(() => parseHtpStore(opening, supplier));
      const pages: HtpPage[] = [];
      const fills: HtpYearPage[] = [];

      for (const direction of ["DESC", "ASC"] as const) {
        for (let page = 1; page <= Math.ceil(total / 25); page++) {
          const raw = yield* read(htpCatalogUrl(supplier, direction, page));

          const parsed = yield* checkTruckCensus(() =>
            parseHtpCatalog(raw, supplier, direction, page, total),
          );

          pages.push(parsed);
        }
      }

      const plan = yield* checkTruckCensus(() => htpYearPlan(supplier, pages, total));

      for (const fill of plan) {
        const url = yield* checkTruckCensus(() =>
          fill.kind === "year"
            ? htpYearUrl(supplier, fill.year, fill.direction, 1)
            : htpYearMakeUrl(supplier, fill.year, fill.make),
        );

        const raw = yield* read(url);
        const parsed = yield* checkTruckCensus(() => parseHtpYearFill(raw, supplier, fill));
        fills.push(parsed);
      }

      const closing = yield* read(htpStoreUrl(supplier));
      const settled = yield* checkTruckCensus(() => parseHtpStore(closing, supplier));

      if (settled !== total)
        return yield* new InvalidTruckCensus({
          message: "HeavyTruckParts closing store total changed.",
        });

      const result = yield* checkTruckCensus(() =>
        htpSupplierSnapshot(supplier, htpRoster(supplier, pages, fills, total), year),
      );

      for (const vehicle of result.vehicles) {
        if (vehicles.has(vehicle.vin))
          return yield* new InvalidTruckCensus({
            message: "HeavyTruckParts VIN appears at multiple physical yards.",
          });
        vehicles.set(vehicle.vin, vehicle);
      }

      for (const vin of result.observedVins) {
        const yards = presence.get(vin) ?? new Set<string>();
        yards.add(supplier.code);
        presence.set(vin, yards);
      }

      accounting.recordsProcessed += result.accounting.recordsProcessed;
      accounting.recordsRejected += result.accounting.recordsRejected;
      accounting.recordsExcluded += result.accounting.recordsExcluded;
      accounting.duplicateVehicles += result.accounting.duplicateVehicles;
    }

    if (vehicles.size < 277 || [...presence.keys()].some((vin) => vehicles.has(vin)))
      return yield* new InvalidTruckCensus({
        message: "HeavyTruckParts source inventory floor or rejected VIN ownership failed.",
      });

    return {
      vehicles: [...vehicles.values()],
      yards: HTP_SUPPLIERS.map((supplier) => supplier.yard),
      observedVins: [...presence.keys()],
      presence: [...presence].flatMap(([vin, yards]) =>
        [...yards].map((locationCode) => ({ vin, locationCode })),
      ),
      accounting,
    };
  });
}
