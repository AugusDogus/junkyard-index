import { carSitemapPaths } from "@junkyard-index/inventory/car-catalog";
import type { LandingArrivalInput } from "@junkyard-index/inventory/landing-page";
import type { MakeRollup } from "@junkyard-index/inventory/make-pages";
import {
  arrivalCandidate,
  mergeArrivals,
  type ModelArrival,
  type ModelTotals,
  rankArrivals,
  type RankedArrival,
  vehicleModelKey,
} from "@junkyard-index/inventory/model-detail";
import { Effect } from "effect";
import { type OpenCars, type YardCars, YardSnapshotFormat } from "../yard-snapshots/format.ts";
import type { SiteDirectory } from "../yard-snapshots/site-directory.ts";

type Yard = SiteDirectory["yards"][number];

type Car = YardCars["rows"][number];

interface Spelling {
  readonly make: string;
  readonly model: string;
  /** Null when the car names no model we have a page for. */
  readonly key: string | null;
}

type Total = { count: number; minYear: number; maxYear: number };

/** Tens of thousands of these are held at once, so the car is packed until its page is written. */
interface KeptArrival extends RankedArrival {
  readonly packed: ReturnType<OpenCars["pack"]>;
  readonly yard: Yard;
  readonly bodyClass: string | null;
}

type NewestCar = Omit<typeof LandingArrivalInput.Type, "checkedAt" | "checkUnknown"> & {
  readonly vin: string;
};

/** How many of the newest cars the home page picks its own from. */
const NEWEST = 500;

const newestFirst = (a: NewestCar, b: NewestCar) =>
  b.indexedAt - a.indexedAt || a.vin.localeCompare(b.vin);

const byBytes = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function addTo<K>(totals: Map<K, Total>, key: K, count: number, minYear: number, maxYear: number) {
  const total = totals.get(key);

  if (total) {
    total.count += count;
    total.minYear = Math.min(total.minYear, minYear);
    total.maxYear = Math.max(total.maxYear, maxYear);
  } else totals.set(key, { count, minYear, maxYear });
}

/** The value at `key`, made on first use. */
function at<K, V>(values: Map<K, V>, key: K, make: () => V) {
  const known = values.get(key);

  if (known !== undefined) return known;
  const value = make();
  values.set(key, value);

  return value;
}

/** Naming a model is slow, and a yard repeats a few hundred spellings thousands of times. */
function spellingList() {
  const list: Spelling[] = [];
  const byMake = new Map<string, Map<string, number>>();

  return {
    list,
    numberOf: ({ make, model }: Car) =>
      at(
        at(byMake, make, () => new Map<string, number>()),
        model,
        () => list.push({ make, model, key: vehicleModelKey({ make, model }) }) - 1,
      ),
  };
}

/** Numbers in groups of four. A hundred thousand groups as objects would be 15 MB. */
const GROUP = 4;

/**
 * What car pages show, gathered one yard at a time. Between yards it holds counts and the few cars
 * a page can still show, never a whole yard: a Worker has 128 MB for all of it.
 */
export function carTotals() {
  const spellings = spellingList();
  const yards: { readonly yard: Yard; readonly counts: Int32Array }[] = [];
  /** By model: yard number, count, first year, last year. */
  const byModel = new Map<string, number[]>();
  const arrivals = new Map<string, readonly KeptArrival[]>();
  let newest: readonly NewestCar[] = [];

  /** Every yard's count of every spelling, in the order the pages break ties by. */
  function* rollups(): Generator<typeof MakeRollup.Type> {
    const ordered = yards.toSorted(
      (a, b) => byBytes(a.yard.source, b.yard.source) || byBytes(a.yard.code, b.yard.code),
    );

    for (const { yard, counts } of ordered)
      for (let i = 0; i < counts.length; i += GROUP) {
        const [number = 0, count = 0, minYear = 0, maxYear = 0] = counts.subarray(i, i + GROUP);
        const spelling = spellings.list[number];

        if (spelling)
          yield [yard.source, yard.code, spelling.make, spelling.model, count, minYear, maxYear];
      }
  }

  return {
    /** Call `add` with each of the yard's cars, then `finish` once. */
    startYard(yard: Yard) {
      const counts = new Map<number, Total>();

      const models = new Map<
        string,
        (ReturnType<typeof arrivalCandidate> & { readonly index: number })[]
      >();

      const oldest = newest[NEWEST - 1]?.indexedAt ?? -Infinity;
      const found: NewestCar[] = [];

      return {
        add(row: Car, index: number) {
          const number = spellings.numberOf(row);
          addTo(counts, number, 1, row.year, row.year);
          const key = spellings.list[number]?.key ?? null;

          if (key !== null) at(models, key, () => []).push({ ...arrivalCandidate(row), index });

          if (
            yard.arrivalsSince !== null &&
            row.first_seen_at > yard.arrivalsSince &&
            row.first_seen_at >= oldest
          )
            found.push({
              vin: row.vin,
              year: row.year,
              make: row.make,
              model: row.model,
              source: yard.source,
              locationCode: yard.code,
              city: yard.city,
              state: yard.state,
              imageUrl: row.image_url,
              indexedAt: row.first_seen_at,
            });
        },

        finish(cars: OpenCars) {
          const named = [...counts].flatMap(([number, total]) => {
            const spelling = spellings.list[number];

            return spelling ? [{ number, spelling, total }] : [];
          });

          named.sort(
            (a, b) =>
              byBytes(a.spelling.make, b.spelling.make) ||
              byBytes(a.spelling.model, b.spelling.model),
          );

          const groups = named.flatMap(({ number, total: { count, minYear, maxYear } }) => [
            number,
            count,
            minYear,
            maxYear,
          ]);

          yards.push({ yard, counts: Int32Array.from(groups) });

          for (const { spelling, total } of named)
            if (spelling.key !== null)
              at(byModel, spelling.key, () => []).push(
                yards.length - 1,
                total.count,
                total.minYear,
                total.maxYear,
              );

          for (const [key, listed] of models) {
            const best = mergeArrivals(arrivals.get(key) ?? [], rankArrivals(listed));

            arrivals.set(
              key,
              best.map((entry) => {
                if ("packed" in entry) return entry;
                const { index, ...ranked } = entry;

                return {
                  ...ranked,
                  yard,
                  packed: cars.pack(index),
                  bodyClass: cars.bodyClassOf(entry.vin),
                };
              }),
            );
          }

          if (found.length > 0) newest = [...newest, ...found].sort(newestFirst).slice(0, NEWEST);
        },
      };
    },

    rollups: () => [...rollups()],
    newest: () => newest,

    sitemapPaths: () =>
      carSitemapPaths(
        Array.from(rollups(), ([source, locationCode, make, model, count]) => ({
          source,
          locationCode,
          make,
          model,
          count,
        })),
        new Set(),
      ),

    /** One model's cars: how many each yard has, and the few worth showing. */
    model: Effect.fnUntraced(function* (key: string) {
      const groups = byModel.get(key) ?? [];
      const totals = new Map<string, Total>();

      for (let i = 0; i < groups.length; i += GROUP) {
        const [number = 0, count = 0, minYear = 0, maxYear = 0] = groups.slice(i, i + GROUP);
        const yard = yards[number]?.yard;

        if (yard) addTo(totals, yard.source + ":" + yard.code, count, minYear, maxYear);
      }

      const kept = arrivals.get(key) ?? [];
      const shown: (typeof ModelArrival.Type)[] = [];

      for (const { packed, yard } of kept)
        for (const row of yield* YardSnapshotFormat.unpackCar(packed))
          shown.push({
            ...row,
            source: yard.source,
            location_code: yard.code,
            state_abbr: yard.state,
          });

      return {
        totals: totals satisfies ModelTotals,
        arrivals: shown,
        bodyClasses: new Map(kept.map(({ vin, bodyClass }) => [vin, bodyClass])),
      };
    }),
  };
}
