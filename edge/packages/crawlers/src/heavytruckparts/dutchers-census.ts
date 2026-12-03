import { Effect } from "effect";
import { parseDutchersCatalog, type DutchersPage } from "./dutchers-pages.ts";
import { parseDutchersScope, parseDutchersStore } from "./dutchers-scope.ts";
import { dutchersRoster, dutchersSnapshot } from "./dutchers-snapshot.ts";
import {
  DUTCHERS_PAGE_SIZE,
  DUTCHERS_SCOPE,
  DUTCHERS_STORE,
  DUTCHERS_YARD,
  dutchersCatalogUrl,
} from "./dutchers-yard.ts";
import { checkTruckCensus, InvalidTruckCensus } from "./failure.ts";
import { heavyTruckPartsHash } from "./html.ts";

export function readDutchersCensus(
  read: (url: string) => Effect.Effect<string, InvalidTruckCensus>,
) {
  return Effect.gen(function* () {
    const rawScope = yield* read(DUTCHERS_SCOPE);
    const scope = yield* checkTruckCensus(() => parseDutchersScope(rawScope));
    const rawStore = yield* read(DUTCHERS_STORE);
    const total = yield* checkTruckCensus(() => parseDutchersStore(rawStore));
    const count = Math.ceil(total / DUTCHERS_PAGE_SIZE);
    const snapshots: DutchersPage[][] = [];

    for (const stage of [0, 1]) {
      const pages: DutchersPage[] = [];

      for (const direction of ["DESC", "ASC"] as const) {
        for (let page = 1; page <= count; page++) {
          const raw = yield* read(dutchersCatalogUrl(direction, page));

          const parsed = yield* checkTruckCensus(() =>
            parseDutchersCatalog(raw, direction, page, total),
          );

          pages.push(parsed);
        }
      }

      snapshots[stage] = pages;
    }

    const [opening, closing] = snapshots;

    if (!opening || !closing)
      return yield* new InvalidTruckCensus({
        message: "Dutcher census lacks both native sort passes.",
      });

    const closingStore = yield* read(DUTCHERS_STORE);
    const finalTotal = yield* checkTruckCensus(() => parseDutchersStore(closingStore));
    const closingScope = yield* read(DUTCHERS_SCOPE);
    const finalScope = yield* checkTruckCensus(() => parseDutchersScope(closingScope));

    return yield* checkTruckCensus(() => {
      const records = dutchersRoster(opening, total);
      const finalRecords = dutchersRoster(closing, total);

      if (
        finalTotal !== total ||
        finalScope.fingerprint !== scope.fingerprint ||
        heavyTruckPartsHash(JSON.stringify(records)) !==
          heavyTruckPartsHash(JSON.stringify(finalRecords))
      )
        throw new Error("Dutcher closing controls changed owner, store total or native item data");

      const snapshot = dutchersSnapshot(records, scope);

      return {
        ...snapshot,
        yards: [DUTCHERS_YARD],
        presence: snapshot.observedVins.map((vin) => ({ vin, locationCode: DUTCHERS_YARD.code })),
      };
    });
  });
}
