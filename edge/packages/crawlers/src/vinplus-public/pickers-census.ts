import { Effect, Match } from "effect";
import {
  parseVinplusPairSearch,
  vinplusPairQuery,
  type VinplusPair,
  type VinplusRecord,
} from "../vinplus/protocol.ts";
import {
  check,
  get,
  InvalidPublicVinplusCensus,
  orderJson,
  post,
  type ReadCheckpoint,
  type ReadControl,
} from "./controls.ts";
import {
  parsePickersApp,
  parsePickersConfig,
  parsePickersInventory,
  parsePickersOwner,
  pickersPairs,
  type PickersNativeRow,
} from "./pickers-parser.ts";
import { transformPickersRecord } from "./pickers-transform.ts";
import {
  PICKERS_OPERATOR_ID,
  PICKERS_SEARCH_URL,
  PICKERS_SITES,
  type PickersSite,
} from "./pickers-yards.ts";

type PickersVehicle = NonNullable<ReturnType<typeof transformPickersRecord>["vehicle"]>;

type PickersRecord = VinplusRecord & { readonly conflicts: readonly string[] };

function native(read: ReadControl, site: PickersSite, make?: string) {
  return Effect.gen(function* () {
    const target = site.origin + "/Home/Inventory";

    const raw = yield* read(
      make === undefined
        ? get(target)
        : post(target, new URLSearchParams({ VehicleMake: make, VehicleModel: "" }).toString()),
    );

    return yield* check(() => parsePickersInventory(raw, site));
  });
}

function setup(read: ReadControl, site: PickersSite) {
  return Effect.gen(function* () {
    const rawOwner = yield* read(get(site.origin + "/"));
    const owner = yield* check(() => parsePickersOwner(rawOwner, site));
    const rawApp = yield* read(get(site.appUrl));
    const app = yield* check(() => parsePickersApp(rawApp, site));
    const { makes } = yield* native(read, site);
    const rawConfig = yield* read(get(site.configUrl));
    const config = yield* check(() => parsePickersConfig(rawConfig, site));

    return { owner, app, makes, config };
  });
}

type SiteScope = Effect.Success<ReturnType<typeof setup>>;

function stableRecord({ daysInYard: _daysInYard, ...record }: VinplusRecord) {
  return JSON.stringify(orderJson(record));
}

function query(read: ReadControl, site: PickersSite, pair: VinplusPair) {
  return Effect.gen(function* () {
    const scope = {
      yardId: PICKERS_OPERATOR_ID,
      yardName: site.vendorName,
      sourceSystem: "crush" as const,
      stock: /^STK\d{6}$/,
    };

    const body = JSON.stringify(vinplusPairQuery(scope, pair, site.locationId));
    const raw = yield* read(post(PICKERS_SEARCH_URL, body));
    const records = yield* check(() => parseVinplusPairSearch(raw, scope, pair, 2_000, "retain"));
    const byStock = new Map<string, { first: VinplusRecord; identities: Set<string> }>();
    const order = [];

    for (const record of records) {
      const identity = stableRecord(record);
      const prior = byStock.get(record.stock);
      order.push(identity);

      if (prior) prior.identities.add(identity);
      else byStock.set(record.stock, { first: record, identities: new Set([identity]) });
    }

    return {
      records: [...byStock.values()].map(({ first, identities }) => ({
        ...first,
        conflicts: identities.size > 1 ? [...identities].sort() : [],
      })),
      order: JSON.stringify(order),
    };
  });
}

function classify(
  site: PickersSite,
  nativeRows: Map<string, PickersNativeRow>,
  records: Map<string, PickersRecord>,
) {
  const stocks = [...new Set([...nativeRows.keys(), ...records.keys()])].sort();

  if (stocks.length > 2_500) throw new Error("Pickers native/API union exceeds the stock bound.");
  const vehicles: PickersVehicle[] = [];
  const observedVins: string[] = [];

  for (const stock of stocks) {
    const result = transformPickersRecord(
      nativeRows.get(stock) ?? null,
      records.get(stock) ?? null,
      site,
    );

    if (result.status === "available") vehicles.push(result.vehicle);
    else if (result.vin) observedVins.push(result.vin);
  }

  const rejected = stocks.length - vehicles.length;

  if (
    !vehicles.length ||
    rejected / stocks.length > 0.1 ||
    new Set(vehicles.map(({ vin }) => vin)).size !== vehicles.length
  )
    throw new Error("Pickers complete census exceeds its rejection limit or reuses a VIN.");

  return { vehicles, observedVins, rejected, processed: stocks.length };
}

function readSite(site: PickersSite, takeStep: () => ReadCheckpoint | undefined) {
  return Effect.gen(function* () {
    const nativeRows = new Map<string, PickersNativeRow>();
    const openPages = new Map<string, string>();
    const records = new Map<string, PickersRecord>();
    const selectorDigests: string[] = [];
    const phases = ["opening", "queries", "closing", "bookends"] as const;
    let scope: SiteScope | undefined;
    let pairs: VinplusPair[] = [];
    let occurrences = 0;

    for (const phase of phases) {
      let offset = 0;

      let total = Match.value(phase).pipe(
        Match.when("queries", () => pairs.length),
        Match.when("bookends", () => 2),
        Match.orElse(() => scope?.makes.length ?? 1),
      );

      while (offset < total) {
        const step = takeStep();

        if (!step)
          return yield* new InvalidPublicVinplusCensus({
            message: "Pickers archive ended before all three yards closed.",
          });
        const { read } = step;

        if (!scope) {
          scope = yield* setup(read, site);
          total = scope.makes.length;
        } else {
          const menu = yield* native(read, site);
          const rawConfig = yield* read(get(site.configUrl));
          const config = yield* check(() => parsePickersConfig(rawConfig, site));

          if (JSON.stringify(scope.makes) !== JSON.stringify(menu.makes) || config !== scope.config)
            return yield* new InvalidPublicVinplusCensus({
              message: "Pickers resumed with a different native directory or VinPlus location.",
            });
        }

        if (offset + step.pages > total)
          return yield* new InvalidPublicVinplusCensus({
            message: "Pickers checkpoint exceeds its single census phase.",
          });

        for (let index = offset; index < offset + step.pages; index++) {
          if (phase === "opening" || phase === "closing") {
            const make = scope.makes[index];

            if (!make)
              return yield* new InvalidPublicVinplusCensus({
                message: "Pickers archive lacks a native make.",
              });
            const page = yield* native(read, site, make);
            const serialized = JSON.stringify(page.rows);

            if (
              JSON.stringify(scope.makes) !== JSON.stringify(page.makes) ||
              page.rows.some((row) => row.make !== make)
            )
              return yield* new InvalidPublicVinplusCensus({
                message: "Pickers native make page has a conflicting directory or owner.",
              });

            if (phase === "opening") {
              openPages.set(make, serialized);

              for (const row of page.rows) {
                if (nativeRows.has(row.stock))
                  return yield* new InvalidPublicVinplusCensus({
                    message: "Pickers native stock repeats across make pages.",
                  });
                nativeRows.set(row.stock, row);
              }
            } else if (serialized !== openPages.get(make))
              return yield* new InvalidPublicVinplusCensus({
                message: "Pickers closing native stock rows changed.",
              });
          } else {
            const queryIndex = phase === "queries" || index === 0 ? index : pairs.length - 1;
            const pair = pairs[queryIndex];

            if (!pair)
              return yield* new InvalidPublicVinplusCensus({
                message: "Pickers archive lacks a literal make/model query.",
              });
            const result = yield* query(read, site, pair);

            if (phase === "bookends") {
              if (selectorDigests[queryIndex] !== result.order)
                return yield* new InvalidPublicVinplusCensus({
                  message: "Pickers exact closing query changed.",
                });
            } else {
              selectorDigests.push(result.order);
              occurrences += result.records.length;

              for (const record of result.records) {
                const prior = records.get(record.stock);

                if (prior && stableRecord(prior) !== stableRecord(record))
                  return yield* new InvalidPublicVinplusCensus({
                    message: "Pickers repeated stock changed its stable record.",
                  });
                records.set(record.stock, prior ?? record);
              }
            }
          }
        }

        offset += step.pages;

        if (phase === "bookends" && offset === total) {
          const rawOwner = yield* read(get(site.origin + "/"));
          const owner = yield* check(() => parsePickersOwner(rawOwner, site));
          const rawApp = yield* read(get(site.appUrl));
          const app = yield* check(() => parsePickersApp(rawApp, site));

          if (owner !== scope.owner || app !== scope.app)
            return yield* new InvalidPublicVinplusCensus({
              message: "Pickers closing owner or published app changed.",
            });
          const result = yield* check(() => classify(site, nativeRows, records));
          yield* step.verify(result);

          return result;
        }

        yield* step.verify({ vehicles: [], observedVins: [] });
      }

      if (phase === "opening") {
        pairs = yield* check(() => pickersPairs([...nativeRows.values()]));

        if (!pairs.length || pairs.length > 512 || nativeRows.size > 2_000)
          return yield* new InvalidPublicVinplusCensus({
            message: "Pickers native selector directory is empty or oversized.",
          });
      }

      if (occurrences > 20_000)
        return yield* new InvalidPublicVinplusCensus({
          message: "Pickers public selector occurrences exceed the budget.",
        });
    }

    return yield* new InvalidPublicVinplusCensus({
      message: "Pickers never reached a terminal site census.",
    });
  });
}

export function readPickersCensus(steps: readonly ReadCheckpoint[]) {
  return Effect.gen(function* () {
    const sites = Object.values(PICKERS_SITES);
    const vehicles: PickersVehicle[] = [];
    const presence: { vin: string; locationCode: string }[] = [];
    let checkpoint = 0;
    let processed = 0;
    let rejected = 0;

    for (const site of sites) {
      const result = yield* readSite(site, () => steps[checkpoint++]);
      vehicles.push(...result.vehicles);
      presence.push(
        ...[...new Set(result.observedVins)].map((vin) => ({ vin, locationCode: site.yard.code })),
      );
      processed += result.processed;
      rejected += result.rejected;
    }

    if (
      checkpoint !== steps.length ||
      vehicles.length !== new Set(vehicles.map(({ vin }) => vin)).size
    )
      return yield* new InvalidPublicVinplusCensus({
        message: "Pickers archive has extra checkpoints or conflicting physical VIN owners.",
      });

    return {
      yards: sites.map(({ yard }) => yard),
      vehicles,
      observedVins: presence.map(({ vin }) => vin),
      presence,
      accounting: { accepted: vehicles.length, processed, rejected, duplicates: 0 },
    };
  });
}
