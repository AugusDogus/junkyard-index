import { Effect } from "effect";
import {
  parseVinplusAnalytics,
  parseVinplusPairSearch,
  vinplusOptionalText,
  vinplusPairQuery,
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
import { jolietYearCounts } from "./joliet-parser.ts";
import { vinplusSourceDate } from "./source-date.ts";
import {
  parseUwrenchConfig,
  parseUwrenchInventory,
  parseUwrenchOwner,
  uwrenchNativeDate,
  UWRENCH_MAX_STOCKS,
  UWRENCH_SCOPE,
  type UwrenchNativeRow,
  type UwrenchRecord,
} from "./uwrench-parser.ts";
import {
  transformUwrenchExtra,
  transformUwrenchRow,
  uwrenchRecordVin,
  uwrenchStableRecord,
} from "./uwrench-transform.ts";
import {
  UWRENCH_ANALYTICS_URL,
  UWRENCH_CONFIG_URL,
  UWRENCH_INVENTORY_URL,
  UWRENCH_ORIGIN,
  UWRENCH_SEARCH_URL,
  UWRENCH_YARD,
} from "./uwrench-yard.ts";

function context(read: ReadControl) {
  return Effect.gen(function* () {
    const owner = yield* read(get(UWRENCH_ORIGIN + "/"));
    yield* check(() => parseUwrenchOwner(owner));
    const raw = yield* read(get(UWRENCH_INVENTORY_URL));
    const table = yield* check(() => parseUwrenchInventory(raw));
    const configuration = yield* read(get(UWRENCH_CONFIG_URL));
    const config = yield* check(() => parseUwrenchConfig(configuration));
    const counts = yield* read(get(UWRENCH_ANALYTICS_URL));
    const analytics = yield* check(() => parseVinplusAnalytics(counts));

    return { ...table, config, analytics };
  });
}

type UwrenchContext = Effect.Success<ReturnType<typeof context>>;

const stableRecord = (record: UwrenchRecord) =>
  JSON.stringify(orderJson(uwrenchStableRecord(record)));

const selectorDigest = (records: readonly UwrenchRecord[]) =>
  JSON.stringify(records.toSorted((a, b) => a.stock.localeCompare(b.stock)).map(stableRecord));

function validateJoin(row: UwrenchNativeRow, record: UwrenchRecord) {
  const make = vinplusOptionalText(record.make);
  const nativeMake = vinplusOptionalText(row.make);
  const position = vinplusOptionalText(record.vehicleRow);
  const nativePosition = vinplusOptionalText(row.row);
  const date = vinplusSourceDate(record.dateAdded);
  const nativeDate = uwrenchNativeDate(row.sourceSetDate);

  if (
    (row.year !== null && row.year !== record.year) ||
    (make && nativeMake && make !== nativeMake) ||
    (position && nativePosition && position !== nativePosition) ||
    (date &&
      nativeDate &&
      date.slice(5, 7) + "/" + date.slice(8, 10) + "/" + date.slice(2, 4) !== nativeDate)
  )
    throw new Error("Tri-State stock/year/make/position/calendar contradicts its native row.");
}

function classify(scope: UwrenchContext, records: ReadonlyMap<string, UwrenchRecord>) {
  if (JSON.stringify(jolietYearCounts(records.values())) !== JSON.stringify(scope.analytics))
    throw new Error("Tri-State complete API union differs from its published year counts.");

  const native = new Map(scope.rows.map((row) => [row.stock, row]));
  const vins = new Map<string, string>();

  for (const record of records.values()) {
    const row = native.get(record.stock);

    if (row) validateJoin(row, record);
    const vin = uwrenchRecordVin(record);
    const prior = vin ? vins.get(vin) : undefined;

    if (prior && prior !== record.stock)
      throw new Error("Distinct Tri-State stocks reuse a valid VIN.");

    if (vin) vins.set(vin, record.stock);
  }

  const dispositions = scope.rows.map((row) => transformUwrenchRow(row, records.get(row.stock)));

  for (const stock of [...records.keys()].filter((stock) => !native.has(stock)).sort()) {
    const record = records.get(stock);

    if (record) dispositions.push(transformUwrenchExtra(record));
  }

  const vehicles = dispositions.flatMap((value) =>
    value.status === "available" ? [value.vehicle] : [],
  );

  const observedVins = [
    ...new Set(
      dispositions.flatMap((value) =>
        value.status === "rejected" && value.vin ? [value.vin] : [],
      ),
    ),
  ];

  const rejected = dispositions.length - vehicles.length;

  if (!vehicles.length || rejected / dispositions.length > 0.1)
    throw new Error("Tri-State complete census violates the 10% rejection limit.");

  return {
    yards: [UWRENCH_YARD],
    vehicles,
    observedVins,
    presence: [...new Set(observedVins)].map((vin) => ({ vin, locationCode: UWRENCH_YARD.code })),
    accounting: {
      accepted: vehicles.length,
      processed: dispositions.length,
      rejected,
      duplicates: 0,
    },
  };
}

export function readUwrenchCensus(steps: readonly ReadCheckpoint[]) {
  return Effect.gen(function* () {
    let opening: UwrenchContext | undefined;
    let next = 0;
    const digests: string[] = [];
    const records = new Map<string, UwrenchRecord>();
    let settled: ReturnType<typeof classify> | undefined;

    for (const step of steps) {
      const scope = yield* context(step.read);
      opening ??= scope;
      const pairs = scope.pairs;
      const scanning = next < pairs.length;
      const limit = scanning ? pairs.length : pairs.length * 2;

      if (settled || JSON.stringify(opening) !== JSON.stringify(scope) || next + step.pages > limit)
        return yield* new InvalidPublicVinplusCensus({
          message:
            "Tri-State changed the verified native context or crossed the scan/verify boundary.",
        });

      for (const _ of Array.from({ length: step.pages })) {
        const index = next % pairs.length;
        const pair = pairs[index];

        if (!pair)
          return yield* new InvalidPublicVinplusCensus({
            message: "Tri-State archive lacks an exact native selector.",
          });

        const raw = yield* step.read(
          post(UWRENCH_SEARCH_URL, JSON.stringify(vinplusPairQuery(UWRENCH_SCOPE, pair, null))),
        );

        const matches = yield* check(() =>
          parseVinplusPairSearch(raw, UWRENCH_SCOPE, pair, UWRENCH_MAX_STOCKS),
        );

        const digest = selectorDigest(matches);

        if (scanning) {
          for (const record of matches) {
            const prior = records.get(record.stock);

            if (prior && stableRecord(prior) !== stableRecord(record))
              return yield* new InvalidPublicVinplusCensus({
                message: "Tri-State repeated stock changed its stable record.",
              });
            records.set(record.stock, record);
          }

          digests.push(digest);
        } else if (digest !== digests[index])
          return yield* new InvalidPublicVinplusCensus({
            message: "Tri-State closing selector changed its whole response.",
          });
        next++;
      }

      if (next === 2 * pairs.length) {
        const closing = yield* context(step.read);

        if (JSON.stringify(closing) !== JSON.stringify(opening))
          return yield* new InvalidPublicVinplusCensus({
            message: "Tri-State closing owner, donor table, API configuration or counts changed.",
          });
        settled = yield* check(() => classify(scope, records));
      }

      yield* step.verify(settled ?? { vehicles: [], observedVins: [] });
    }

    if (!settled)
      return yield* new InvalidPublicVinplusCensus({
        message: "Tri-State replay ended before verifying every native selector.",
      });

    return settled;
  });
}
