import { VinplusRecordUnion } from "./record-union.ts";
import { VinplusCoverage } from "./coverage.ts";
import { Schema } from "effect";
import { VINPLUS_API, type VinplusTenant } from "./roster.ts";
import { VINPLUS_NOT_PUBLISHED, VinplusRejected } from "./error.ts";
import {
  parseVinplusAnalytics,
  parseVinplusYearSearch,
  vinplusOptionalText,
  vinplusYearQuery,
  vinplusStableRecord,
  type VinplusRecord,
  type VinplusScope,
} from "./protocol.ts";

/** Saved responses per physical yard, enforced by the cursor schema. */
export const VINPLUS_MAX_YARD_REQUESTS = 1024;

export const vinplusScope = (tenant: VinplusTenant): VinplusScope => ({
  yardId: tenant.yardId,
  yardName: tenant.inventory.kind === "crush" ? tenant.label : tenant.inventory.yardLocation,
  sourceSystem: tenant.inventory.kind,
  stock:
    tenant.inventory.kind === "crush"
      ? new RegExp(`^STK\\d{${tenant.inventory.stockDigits}}$`)
      : /^(?:X?PUP\d{1,12}|\d{12})$/,
});

export interface VinplusControl {
  url: string;
  yard: string;
  mime: "text/html" | "application/json";
  body: string | null;
}

type Counts = ReturnType<typeof parseVinplusAnalytics>;

export interface VinplusRange {
  min: number;
  max: number;
  make: string | null;
}

const stable = (records: readonly VinplusRecord[]) =>
  JSON.stringify(records.map(vinplusStableRecord));

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

const canonicalJson = (raw: string) => JSON.stringify(decodeJson(raw));

const get = (
  url: string,
  yard: string,
  mime: VinplusControl["mime"] = "application/json",
): VinplusControl => ({ url, yard, mime, body: null });

const search = (tenant: VinplusTenant, range: VinplusRange): VinplusControl => ({
  url: VINPLUS_API + "/searchVehicleHttp",
  yard: tenant.yard.code,
  mime: "application/json",
  body: JSON.stringify(vinplusYearQuery(vinplusScope(tenant), range.min, range.max, range.make)),
});

function* readRange(
  tenant: VinplusTenant,
  range: VinplusRange,
): Generator<VinplusControl, VinplusRecord[], string> {
  const records = parseVinplusYearSearch(
    yield search(tenant, range),
    vinplusScope(tenant),
    range.min,
    range.max,
    range.make,
  );

  if (range.make !== null && records.length >= 100)
    throw new Error(
      `${tenant.yardId} ${range.min}-${range.max} ${range.make}: public query reached the silent 100-record cap; requalify narrower controls`,
    );

  return records;
}
/** A partitioned year to supplement. A large year stops once it reconciles
 * with its advertised count. A capped year cannot: its count comes from a
 * stale distribution, so it reads every candidate make. */

type Supplement = { kind: "large"; year: number; count: number } | { kind: "capped"; year: number };

const untried = (ranges: readonly VinplusRange[], year: number, candidates: readonly string[]) => {
  const tried = new Set(
    ranges.flatMap((range) => (range.min === year && range.max === year ? [range.make] : [])),
  );

  return candidates.filter((make) => !tried.has(make));
};
/** Append only literal, not-yet-read make partitions until each year reconciles. */

function* supplementRanges(
  tenant: VinplusTenant,
  years: readonly Supplement[],
  candidates: readonly string[],
  ranges: VinplusRange[],
  pages: VinplusRecord[][],
  union: VinplusRecordUnion,
): Generator<VinplusControl, void, string> {
  for (const row of years) {
    for (const make of untried(ranges, row.year, candidates)) {
      if (row.kind === "large" && union.yearCount(row.year) === row.count) break;
      const range = { min: row.year, max: row.year, make };
      const records = yield* readRange(tenant, range);
      pages.push(records);
      union.add(records);
      ranges.push(range);
    }
  }
}
/** Literal make selectors from a capped discovery response, which supplies
 * selectors only and never donors. */

function discoveredMakes(
  tenant: VinplusTenant,
  year: number,
  records: readonly VinplusRecord[],
): string[] {
  const literals = new Set<string>();

  for (const record of records) {
    const make = vinplusOptionalText(record.make);

    if (make === null)
      throw new Error(
        `${tenant.yardId} ${year}: discovery at the 100-record cap returned a record without a literal make, so this year cannot be partitioned by make and ${VINPLUS_NOT_PUBLISHED}. Inspect that record's make in the saved discovery response before retrying`,
      );

    literals.add(make);
  }

  return [...literals].sort();
}

function app(raw: string) {
  if (
    !/<\/html>\s*$/i.test(raw) ||
    !raw.includes("<title>Just In VIN+</title>") ||
    !raw.includes(`var CLOUD_RUN_URL = '${VINPLUS_API}'`)
  )
    throw new Error("Public app no longer publishes the verified VinPlus backend");
}

function config(raw: string, tenant: VinplusTenant) {
  return Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({
        success: Schema.Literal(true),
        yard_info: Schema.Struct({
          yard_id: Schema.Literal(tenant.yardId),
          yard_name: Schema.Literal(tenant.label),
          business_name: Schema.Literal(tenant.label),
          timezone: Schema.Literal(tenant.timezone),
          multi_location_enabled: Schema.Literal(false),
          per_location_mode_enabled: Schema.Literal(false),
          locations: Schema.Tuple([]),
          features: Schema.Struct({ hide_vehicle_search: Schema.Literal(tenant.hiddenSearch) }),
        }),
      }),
    ),
  )(raw);
}
/** Discovery is a control only. Counts, complete per-make reads and closing
 * replays establish donors. Unreachable advertised rows are bounded per yard
 * and reported explicitly after all applicable controls have been exhausted. */

export function* traverseVinplusYard(
  tenant: VinplusTenant,
  delivered: { readonly bodies: number },
): Generator<VinplusControl, { records: VinplusRecord[]; warnings: string[] }, string> {
  const appControl = get(
    `https://vinplus.texnrewards.com/parts/${tenant.slug}`,
    tenant.yard.code,
    "text/html",
  );

  const openingApp = yield appControl;
  app(openingApp);
  const configControl = get(VINPLUS_API + "/api/yard-info/" + tenant.yardId, tenant.yard.code);
  const openingConfig = yield configControl;
  config(openingConfig, tenant);

  const countControl = get(
    VINPLUS_API + "/api/analytics/year-distribution?yard_id=" + tenant.yardId,
    tenant.yard.code,
  );

  const counts = parseVinplusAnalytics(yield countControl);
  const makes = new Map<number, string[]>();

  for (const row of counts.years.filter((row) => row.count > 100)) {
    const range = { min: row.year, max: row.year, make: null };

    const records = parseVinplusYearSearch(
      yield search(tenant, range),
      vinplusScope(tenant),
      row.year,
      row.year,
      null,
    );

    if (records.length !== 100)
      throw new Error(
        `${tenant.yardId} ${row.year}: discovery for a year advertised at ${row.count} returned ${records.length} rows instead of the verified 100-record cap, so large years can no longer be partitioned and ${VINPLUS_NOT_PUBLISHED}. Requalify the year controls`,
      );
    makes.set(row.year, discoveredMakes(tenant, row.year, records));
  }

  const pages: VinplusRecord[][] = [];
  const union = VinplusRecordUnion.create();
  const ranges: VinplusRange[] = [];
  // Years an uncapped null-make search answered whole, and years whose
  // single-year null-make search reached the cap whatever the distribution
  // advertised. A capped year reads every observed and directory make.
  const complete = new Set<number>();
  const split: number[] = [];

  const admit = (range: VinplusRange, records: VinplusRecord[]) => {
    ranges.push(range);
    pages.push(records);
    union.add(records);
  };
  /** The year distribution lags live search, so coverage keeps surplus rows.
   * A null-make response at the silent 100-record cap may be truncated
   * whatever the distribution advertises. It is discovery only, never
   * admitted or replayed: its range is bisected by year, and a capped single
   * year is read by its discovered makes here and later, unlike a large year,
   * by every remaining observed and directory make without stopping early. */

  function* readPlanned(range: VinplusRange): Generator<VinplusControl, void, string> {
    const records = yield* readRange(tenant, range);

    if (range.make === null && records.length < 100)
      for (let year = range.min; year <= range.max; year++) complete.add(year);

    if (range.make !== null || records.length < 100) {
      admit(range, records);

      return;
    }

    if (records.length !== 100)
      throw new Error(
        `${tenant.yardId} ${range.min}-${range.max}: null-make search returned ${records.length} rows, so the verified 100-record cap changed, capped ranges can no longer be detected and ${VINPLUS_NOT_PUBLISHED}. Requalify the year controls`,
      );

    if (range.min < range.max) {
      const middle = Math.floor((range.min + range.max) / 2);
      yield* readPlanned({ min: range.min, max: middle, make: null });
      yield* readPlanned({ min: middle + 1, max: range.max, make: null });

      return;
    }

    split.push(range.min);

    for (const make of discoveredMakes(tenant, range.min, records))
      admit(
        { min: range.min, max: range.min, make },
        yield* readRange(tenant, { min: range.min, max: range.min, make }),
      );
  }

  for (const range of vinplusRanges(counts, makes)) yield* readPlanned(range);
  // A large year can omit a make entirely. Supplement its discovered makes
  // with literal makes observed in the rest of this tenant's opening census.

  const allMakes = [
    ...new Set(
      pages
        .flat()
        .map((record) => vinplusOptionalText(record.make))
        .filter((make) => make !== null),
    ),
  ].sort();

  const large = counts.years.flatMap((row) =>
    row.count > 100 ? [{ kind: "large" as const, ...row }] : [],
  );

  yield* supplementRanges(tenant, large, allMakes, ranges, pages, union);
  let menuJson: string | null = null;
  const menuControl = get(VINPLUS_API + "/api/vehicle-groups", tenant.yard.code);
  const unresolved = large.filter((row) => union.yearCount(row.year) !== row.count);

  if (unresolved.length || split.length) {
    const raw = yield menuControl;

    const menu = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          success: Schema.Literal(true),
          data: Schema.Record(
            Schema.String,
            Schema.Array(Schema.Json).check(Schema.isMaxLength(1000)),
          ),
        }),
      ),
      { onExcessProperty: "error" },
    )(raw);

    const publishedMakes = Object.keys(menu.data).sort();

    if (
      publishedMakes.length < 1 ||
      publishedMakes.length > 128 ||
      publishedMakes.some((make) => vinplusOptionalText(make) !== make)
    )
      throw new Error("Public vehicle directory has invalid make controls");
    menuJson = canonicalJson(raw);
    yield* supplementRanges(tenant, unresolved, publishedMakes, ranges, pages, union);
    // A capped year skips the observed-make pass and never stops early, so
    // its remaining reads are known exactly once the large years are done.
    const cappedMakes = [...new Set([...allMakes, ...publishedMakes])].sort();

    const remaining = split.map((year) => ({
      year,
      makes: untried(ranges, year, cappedMakes).length,
    }));

    const cappedReads = remaining.reduce((sum, row) => sum + row.makes, 0);
    // Opening reads, then each range's closing replay and the closing
    // distribution, configuration, directory and app.
    const required = delivered.bodies + 2 * cappedReads + ranges.length + 4;

    if (required > VINPLUS_MAX_YARD_REQUESTS)
      throw new VinplusRejected({
        message: `${tenant.yardId} years ${split.join(", ")}: each search reached the 100-record cap, so each year must be read by every observed and directory make it has not been read by yet (${remaining.map((row) => `${row.year}: ${row.makes} makes`).join(", ")}). With every closing replay this yard needs ${required} requests, above its ${VINPLUS_MAX_YARD_REQUESTS}-request limit. No directory-make search was made for these years and ${VINPLUS_NOT_PUBLISHED}. The source retries later today, when a refreshed distribution may advertise these years above 100; if this repeats, requalify these years with model controls`,
        retryable: true,
      });
    yield* supplementRanges(
      tenant,
      split.map((year) => ({ kind: "capped" as const, year })),
      cappedMakes,
      ranges,
      pages,
      union,
    );
  }

  const records = union.records();

  if (
    (records.length - new Set(records.map((record) => record.stock)).size) / records.length >
    0.25
  )
    throw new Error("Repeated stock occurrences exceed the 25% duplicate guard");
  const actual = new Map<number, number>();

  for (const record of records) actual.set(record.year, (actual.get(record.year) ?? 0) + 1);
  const coverage = VinplusCoverage.fromCounts(tenant.label, counts, actual, complete);

  for (const [index, range] of ranges.entries()) {
    const closing = yield* readRange(tenant, range);

    if (stable(closing) !== stable(pages[index] ?? []))
      throw new Error(
        "Closing inventory changed a whole record, field or order (derived daysInYard and YardSmart photo signatures are ignored)",
      );
  }

  if (JSON.stringify(parseVinplusAnalytics(yield countControl)) !== JSON.stringify(counts))
    throw new Error("Closing year distribution drifted");
  const closingConfig = yield configControl;
  config(closingConfig, tenant);

  if (canonicalJson(closingConfig) !== canonicalJson(openingConfig))
    throw new Error("Closing public tenant configuration drifted");

  if (menuJson !== null && canonicalJson(yield menuControl) !== menuJson)
    throw new Error("Closing public make directory drifted");
  const closingApp = yield appControl;
  app(closingApp);

  if (closingApp !== openingApp) throw new Error("Public app changed during traversal");

  return { records, warnings: coverage.warnings };
}

function vinplusRanges(
  counts: Counts,
  makes: ReadonlyMap<number, readonly string[]>,
): VinplusRange[] {
  const ranges: Array<VinplusRange & { count: number }> = [];

  for (const row of counts.years) {
    if (row.count > 100) {
      const selectors = makes.get(row.year);

      if (!selectors?.length) throw new Error("Large year lacks completed make discovery");
      ranges.push(
        ...selectors.map((make) => ({
          min: row.year,
          max: row.year,
          make,
          count: 100,
        })),
      );
    } else {
      const prior = ranges.at(-1);

      if (prior && prior.make === null && prior.count + row.count <= 90) {
        prior.max = row.year;
        prior.count += row.count;
      } else
        ranges.push({
          min: row.year,
          max: row.year,
          make: null,
          count: row.count,
        });
    }
  }

  return ranges.map(({ count: _count, ...range }) => range);
}
