import { Effect } from "effect";
import { vinplusOptionalText } from "../vinplus/protocol.ts";
import {
  check,
  get,
  InvalidPublicVinplusCensus,
  post,
  type ReadCheckpoint,
  type ReadControl,
} from "./controls.ts";
import {
  JOLIET_MAX_DISAGREEMENT_RATIO,
  jolietQuery,
  jolietYearCounts,
  parseJolietAnalytics,
  parseJolietConfig,
  parseJolietContact,
  parseJolietInventory,
  parseJolietOwner,
  parseJolietSearch,
  type JolietRecord,
} from "./joliet-parser.ts";
import { jolietRecordIdentity, transformJolietRecord } from "./joliet-transform.ts";
import {
  JOLIET_ANALYTICS_URL,
  JOLIET_CONFIG_URL,
  JOLIET_CONTACT_URL,
  JOLIET_INVENTORY_URL,
  JOLIET_ORIGIN,
  JOLIET_SEARCH_URL,
  JOLIET_YARD,
} from "./joliet-yard.ts";
import { vinplusSourceDate } from "./source-date.ts";

type JolietCanonicalVehicle = NonNullable<ReturnType<typeof transformJolietRecord>["vehicle"]>;

type JolietSeen =
  | {
      stock: string;
      year: number;
      hash: string;
      status: "available" | "conflict" | "incomplete";
      vin: string | null;
    }
  | { stock: string; years: number[]; hash: string; status: "ambiguous"; vin: null };

type JolietContext = Effect.Success<ReturnType<typeof readContext>>;

function readContext(read: ReadControl) {
  return Effect.gen(function* () {
    const owner = yield* read(get(JOLIET_ORIGIN + "/"));
    yield* check(() => parseJolietOwner(owner));
    const contact = yield* read(get(JOLIET_CONTACT_URL));
    yield* check(() => parseJolietContact(contact));
    const inventory = yield* read(get(JOLIET_INVENTORY_URL));
    const table = yield* check(() => parseJolietInventory(inventory));
    const configuration = yield* read(get(JOLIET_CONFIG_URL));
    const config = yield* check(() => parseJolietConfig(configuration));
    const analytics = yield* read(get(JOLIET_ANALYTICS_URL));
    const counts = yield* check(() => parseJolietAnalytics(analytics));

    const years = new Map(
      jolietYearCounts(table.rows).years.map(({ year, count }) => [year, count]),
    );

    for (const { year, count } of counts.years) years.set(year, (years.get(year) ?? 0) - count);

    if (
      [...years.values()].reduce((sum, count) => sum + Math.abs(count), 0) / table.rows.length >
      JOLIET_MAX_DISAGREEMENT_RATIO
    )
      return yield* new InvalidPublicVinplusCensus({
        message: "Joliet native table and API years exceed the disagreement limit.",
      });

    return { ...table, config, counts };
  });
}

function applySearch(
  context: JolietContext,
  records: readonly JolietRecord[],
  seen: Map<string, JolietSeen>,
  vins: Map<string, string>,
) {
  const rows = new Map(context.rows.map((row) => [row.stock, row]));
  const vehicles: JolietCanonicalVehicle[] = [];
  const observedVins: string[] = [];

  let excluded = 0,
    rejected = 0;

  const groups = new Map<string, JolietRecord[]>();

  for (const record of records)
    groups.set(record.stock, [...(groups.get(record.stock) ?? []), record]);

  for (const [stock, group] of groups) {
    const [record] = group;

    if (!record) continue;

    if (group.length > 1) {
      const hash = JSON.stringify(
        group.map((row) => JSON.stringify(jolietRecordIdentity(row))).sort(),
      );

      const prior = seen.get(stock);

      if (prior && (prior.status !== "ambiguous" || prior.hash !== hash))
        throw new Error(
          "Repeated native stock changed its stable record or required identity: " + stock,
        );
      excluded += group.length;

      if (prior) continue;
      seen.set(stock, {
        stock,
        years: group.map((row) => row.year).sort((a, b) => a - b),
        hash,
        status: "ambiguous",
        vin: null,
      });
      continue;
    }

    const row = rows.get(record.stock);

    if (row && row.year !== record.year)
      throw new Error(
        "Native search stock/year is outside the official active inventory: " + record.stock,
      );
    const nativeRow = vinplusOptionalText(record.vehicleRow);
    const date = vinplusSourceDate(record.dateAdded);

    const renderedDate = date
      ? date.slice(5, 7) + "." + date.slice(8, 10) + "." + date.slice(2, 4)
      : null;

    const conflict =
      row &&
      ((row.row && nativeRow && row.row !== nativeRow) ||
        (row.sourceSetDate && renderedDate && row.sourceSetDate !== renderedDate));

    const hash = JSON.stringify(jolietRecordIdentity(record));
    const transformed = transformJolietRecord(record);
    const vin = transformed.status === "available" ? transformed.vehicle.vin : transformed.vin;
    // Invalid required identity rejects the donor whatever its position.
    const status = transformed.status === "available" && conflict ? "conflict" : transformed.status;
    const prior = seen.get(record.stock);

    if (prior) {
      if (prior.hash !== hash || prior.vin !== vin || prior.status !== status)
        throw new Error(
          "Repeated native stock changed its stable record or required identity: " + record.stock,
        );
      excluded++;
      continue;
    }

    const stockForVin = vin ? vins.get(vin) : undefined;

    if (stockForVin && stockForVin !== record.stock)
      throw new Error("Different native stocks reuse valid VIN/serial " + vin);

    if (vin) vins.set(vin, record.stock);

    if (transformed.status === "available" && conflict) {
      seen.set(record.stock, {
        stock: record.stock,
        year: record.year,
        hash,
        status: "conflict",
        vin: transformed.vehicle.vin,
      });
      excluded++;
      observedVins.push(transformed.vehicle.vin);
    } else if (transformed.status === "available") {
      seen.set(record.stock, {
        stock: record.stock,
        year: record.year,
        hash,
        status: "available",
        vin: transformed.vehicle.vin,
      });

      if (row) vehicles.push(transformed.vehicle);
    } else {
      seen.set(record.stock, {
        stock: record.stock,
        year: record.year,
        hash,
        status: "incomplete",
        vin,
      });

      if (row) {
        rejected++;

        if (vin) observedVins.push(vin);
      }
    }

    if (!row) {
      excluded++;
    }
  }

  return {
    vehicles,
    observedVins,
    excluded,
    rejected,
  };
}

function closeJoliet(context: JolietContext, seen: ReadonlyMap<string, JolietSeen>) {
  const stocks = new Set(context.rows.map(({ stock }) => stock));
  const htmlOnly = context.rows.filter(({ stock }) => !seen.has(stock)).length;
  const entries = [...seen.values()];

  const disagreements =
    htmlOnly +
    entries.filter(
      (entry) =>
        !stocks.has(entry.stock) || entry.status === "ambiguous" || entry.status === "conflict",
    ).length;

  const shared = entries.filter(
    (entry) =>
      stocks.has(entry.stock) && (entry.status === "available" || entry.status === "incomplete"),
  );

  const rejected = shared.filter((entry) => entry.status === "incomplete").length;

  const union = jolietYearCounts(
    entries.flatMap((entry) =>
      entry.status === "ambiguous" ? entry.years.map((year) => ({ year })) : [entry],
    ),
  );

  if (
    disagreements / context.rows.length > JOLIET_MAX_DISAGREEMENT_RATIO ||
    rejected === shared.length ||
    rejected / shared.length > 0.1 ||
    JSON.stringify(context.counts) !== JSON.stringify(union)
  )
    throw new Error(
      "Joliet terminal census disagrees with native membership, analytics or rejection limits.",
    );
}

export function readJolietCensus(steps: readonly ReadCheckpoint[]) {
  return Effect.gen(function* () {
    const seen = new Map<string, JolietSeen>();
    const vins = new Map<string, string>();
    const vehicles: JolietCanonicalVehicle[] = [];
    const observedVins: string[] = [];
    let opening: JolietContext | undefined;
    let nextPair = 0;
    let processed = 0;
    let rejected = 0;

    for (const step of steps) {
      const context = yield* readContext(step.read);
      opening ??= context;

      if (
        JSON.stringify(context) !== JSON.stringify(opening) ||
        nextPair + step.pages > context.pairs.length
      )
        return yield* new InvalidPublicVinplusCensus({
          message: "Joliet chunk changes the native directory or overruns its selectors.",
        });
      const batch: JolietCanonicalVehicle[] = [];
      const observed: string[] = [];
      const pairs = context.pairs.slice(nextPair, nextPair + step.pages);

      for (const pair of pairs) {
        const raw = yield* step.read(post(JOLIET_SEARCH_URL, JSON.stringify(jolietQuery(pair))));
        const records = yield* check(() => parseJolietSearch(raw, pair));
        const outcome = yield* check(() => applySearch(context, records, seen, vins));
        batch.push(...outcome.vehicles);
        observed.push(...outcome.observedVins);
        processed += records.length - outcome.excluded;
        rejected += outcome.rejected;
      }

      nextPair += step.pages;

      if (nextPair === context.pairs.length) {
        const closing = yield* readContext(step.read);

        if (JSON.stringify(closing) !== JSON.stringify(opening))
          return yield* new InvalidPublicVinplusCensus({
            message: "Joliet closing owner, inventory, API setup or counts changed.",
          });
        yield* check(() => closeJoliet(context, seen));
      }

      yield* step.verify({ vehicles: batch, observedVins: observed });
      vehicles.push(...batch);
      observedVins.push(...observed);
    }

    if (!opening || nextPair !== opening.pairs.length)
      return yield* new InvalidPublicVinplusCensus({
        message: "Joliet archive ended before its final closing context.",
      });

    return {
      yards: [JOLIET_YARD],
      vehicles,
      observedVins,
      presence: [...new Set(observedVins)].map((vin) => ({ vin, locationCode: JOLIET_YARD.code })),
      accounting: { accepted: vehicles.length, processed, rejected, duplicates: 0 },
    };
  });
}
