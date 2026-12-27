import type { CensusVehicle, PriorRunSnapshot } from "../engine/public.ts";

export const VINPLUS_MIN_YEAR = 1886;
export const VINPLUS_MAX_YEAR = 2100;
export const VINPLUS_SILENT_CAP = 100;

const BIN_TARGET = 80;
const LITERAL_MAX_LEN = 200;

export type VinplusSearchQuery = {
  readonly yearMin: number | null;
  readonly yearMax: number | null;
  readonly make: string | null;
  readonly model: string | null;
};

interface RosterYearMakeModel {
  readonly year: number | null;
  readonly make: string;
  readonly model: string;
}

const isValidYear = (year: number | null): year is number =>
  year !== null && Number.isInteger(year) && year >= VINPLUS_MIN_YEAR && year <= VINPLUS_MAX_YEAR;

export const vinplusQuerySignature = (q: VinplusSearchQuery): string =>
  JSON.stringify([q.yearMin, q.yearMax, q.make, q.model]);

export const formatVinplusQuery = (q: VinplusSearchQuery): string => {
  const years =
    q.yearMin !== null && q.yearMax !== null
      ? q.yearMin === q.yearMax
        ? String(q.yearMin)
        : `${q.yearMin}..${q.yearMax}`
      : "any-year";

  return `${years} make=${q.make ?? "*"} model=${q.model ?? "*"}`;
};

export const sortVinplusStrings = (values: Iterable<string>): readonly string[] =>
  [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

function assertLiteralLength(label: string, value: string): void {
  if (value.length > LITERAL_MAX_LEN) {
    throw new Error(`VinPlus ${label} exceeds ${LITERAL_MAX_LEN} characters.`);
  }
}

/**
 * Packs per-year counts into contiguous [1886..2100] year-range bins (<= binTarget
 * cars per multi-year bin, isolating single years > binTarget). Empty input starts
 * wide at [1886..2100] for adaptive bisection.
 */
export function planVinplusYearBins(
  countsByYear: ReadonlyMap<number, number>,
  binTarget = BIN_TARGET,
): readonly VinplusSearchQuery[] {
  const sortedYears = [...countsByYear.entries()]
    .filter(([year, count]) => isValidYear(year) && count > 0)
    .sort(([a], [b]) => a - b);

  if (sortedYears.length === 0) {
    return [{ yearMin: VINPLUS_MIN_YEAR, yearMax: VINPLUS_MAX_YEAR, make: null, model: null }];
  }

  const bins: VinplusSearchQuery[] = [];
  let binStart = VINPLUS_MIN_YEAR;
  let binCount = 0;

  for (const [year, count] of sortedYears) {
    if (count > binTarget) {
      if (year > binStart) {
        bins.push({ yearMin: binStart, yearMax: year - 1, make: null, model: null });
      }

      bins.push({ yearMin: year, yearMax: year, make: null, model: null });
      binStart = year + 1;
      binCount = 0;
    } else if (binCount > 0 && binCount + count > binTarget) {
      bins.push({ yearMin: binStart, yearMax: year - 1, make: null, model: null });
      binStart = year;
      binCount = count;
    } else {
      binCount += count;
    }
  }

  if (binStart <= VINPLUS_MAX_YEAR) {
    bins.push({ yearMin: binStart, yearMax: VINPLUS_MAX_YEAR, make: null, model: null });
  }

  return bins;
}

/** Plans contiguous [1886..2100] bins from priorRun per-year counts, or wide [1886..2100] when empty. */
export function planVinplusYearBinsFromPrior(
  yardCode: string,
  priorRun: PriorRunSnapshot | undefined,
  binTarget = BIN_TARGET,
): readonly VinplusSearchQuery[] {
  const counts = new Map<number, number>();

  for (const v of priorRun?.priorVehiclesByYard?.get(yardCode) ?? []) {
    if (isValidYear(v.year)) counts.set(v.year, (counts.get(v.year) ?? 0) + 1);
  }

  return planVinplusYearBins(counts, binTarget);
}

/**
 * Plans contiguous [1886..2100] year-range bins plus explicit (make, model) fallback
 * queries for native rows with year === null or year outside [1886..2100].
 */
export function planVinplusTwoListQueries(
  rows: readonly RosterYearMakeModel[],
  binTarget = BIN_TARGET,
): readonly VinplusSearchQuery[] {
  if (rows.length === 0) return [];

  const counts = new Map<number, number>();
  const fallbacks = new Map<string, VinplusSearchQuery>();

  for (const row of rows) {
    if (isValidYear(row.year)) {
      counts.set(row.year, (counts.get(row.year) ?? 0) + 1);
      continue;
    }

    const make = row.make.trim();
    const model = row.model.trim();

    if (make.length === 0 || model.length === 0) continue;
    assertLiteralLength("make", make);
    assertLiteralLength("model", model);

    const query: VinplusSearchQuery = { yearMin: null, yearMax: null, make, model };
    fallbacks.set(vinplusQuerySignature(query), query);
  }

  const sortedFallbacks = sortVinplusStrings(fallbacks.keys()).flatMap((k) => {
    const q = fallbacks.get(k);

    return q !== undefined ? [q] : [];
  });

  return [...planVinplusYearBins(counts, binTarget), ...sortedFallbacks];
}

function collectSplitValues(
  label: "make" | "model",
  exactLiterals: readonly string[],
  roster: readonly RosterYearMakeModel[],
  priorVehicles: readonly CensusVehicle[] | undefined,
  matches: (item: RosterYearMakeModel) => boolean,
): readonly string[] {
  const values = new Set<string>();
  const foldedSeen = new Set<string>();

  const add = (raw: string, skipCaseFolded: boolean) => {
    const value = raw.trim();

    if (value.length === 0) return;
    assertLiteralLength(label, value);
    const folded = value.toUpperCase();

    if (skipCaseFolded && foldedSeen.has(folded)) return;
    values.add(value);
    foldedSeen.add(folded);
  };

  for (const item of exactLiterals) add(item, false);

  for (const row of roster) {
    if (matches(row)) add(row[label], false);
  }

  if (roster.length === 0 && priorVehicles !== undefined) {
    for (const v of priorVehicles) {
      if (matches(v)) add(v[label], true);
    }
  }

  return sortVinplusStrings(values);
}

/**
 * Fail-closed >= 100 split ladder:
 * 1. yearMin < yearMax -> bisect [yearMin..mid] and [mid+1..yearMax].
 * 2. yearMin === yearMax && make === null -> split by make (native union capped literals).
 * 3. make !== null && model === null -> split by model (native union capped literals).
 * 4. Leaf (year, make, model) -> null (caller fails the yard closed).
 */
export function splitCappedVinplusQuery(
  query: VinplusSearchQuery,
  roster: readonly RosterYearMakeModel[],
  capped: { readonly literalMakes: readonly string[]; readonly literalModels: readonly string[] },
  priorVehicles: readonly CensusVehicle[] | undefined,
): readonly VinplusSearchQuery[] | null {
  if (query.yearMin !== null && query.yearMax !== null && query.yearMin < query.yearMax) {
    const mid = Math.floor((query.yearMin + query.yearMax) / 2);

    return [
      { ...query, yearMin: query.yearMin, yearMax: mid },
      { ...query, yearMin: mid + 1, yearMax: query.yearMax },
    ];
  }

  if (
    query.yearMin !== null &&
    query.yearMax !== null &&
    query.yearMin === query.yearMax &&
    query.make === null
  ) {
    const makes = collectSplitValues(
      "make",
      capped.literalMakes,
      roster,
      priorVehicles,
      (row) => row.year === query.yearMin,
    );

    return makes.length > 0
      ? makes.map((make) => ({ yearMin: query.yearMin, yearMax: query.yearMax, make, model: null }))
      : null;
  }

  if (query.make !== null && query.model === null) {
    const targetMake = query.make.trim().toUpperCase();

    const models = collectSplitValues(
      "model",
      capped.literalModels,
      roster,
      priorVehicles,
      (row) =>
        row.make.trim().toUpperCase() === targetMake &&
        (query.yearMin === null || row.year === query.yearMin),
    );

    return models.length > 0 ? models.map((model) => ({ ...query, model })) : null;
  }

  return null;
}
