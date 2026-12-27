import type { CensusVehicle, PriorRunSnapshot } from "../engine/public.ts";

export const VINPLUS_MIN_YEAR = 1886;
export const VINPLUS_MAX_YEAR = 2100;
export const VINPLUS_SILENT_CAP = 100;

const BIN_TARGET = 80;
const LITERAL_MAX_LEN = 200;

/**
 * Curated canonical VinPlus-group make catalog derived from real prod DB makes
 * across all 14 VinPlus yards union VinPlus's `/api/vehicle-groups` directory
 * (57 distinct makes). Used when an API-only yard hits the >= 100 cap on a
 * single year so rare makes hidden in rows 101+ are never missed.
 */
export const VINPLUS_GROUP_MAKES: readonly string[] = [
  "ACURA|AMC|AMERICAN MOTORS|AUDI|BMW|BUICK|CADILLAC|CHEVROLET|CHRYSLER|DAEWOO|DAIHATSU|DATSUN",
  "DODGE|EAGLE|FIAT|FORD|FREIGHTLINER|GEO|GMC|HONDA|HUDSON|HUMMER|HYUNDAI|INFINITI|ISUZU",
  "JAGUAR|JEEP|KAWASAKI|KIA|LAND ROVER|LEXUS|LINCOLN|MAZDA|MERCEDES-BENZ|MERCURY|MERKUR|MG",
  "MINI|MITSUBISHI|NISSAN|OLDSMOBILE|PACKARD|PLYMOUTH|PONTIAC|PORSCHE|RAM|SAAB|SATURN|SCION",
  "SMART|SUBARU|SUZUKI|TOYOTA|TRIUMPH|VOLKSWAGEN|VOLVO|YUGO",
]
  .join("|")
  .split("|");

const RAW_GROUP_MODELS = {
  FORD: "BRONCO|BRONCO II|BRONCO SPORT|C-MAX|CONTOUR|CROWN VICTORIA|E-150|E-250|E-350|ECONOLINE|ECOSPORT|EDGE|ESCAPE|ESCORT|EXCURSION|EXPEDITION|EXPEDITION MAX|EXPLORER|EXPLORER SPORT TRAC|F-150|F150|F-250|F250|F-350|F350|F-450|F-SUPER DUTY|FESTIVA|FIESTA|FIVE HUNDRED|FLEX|FOCUS|FREESTAR|FREESTYLE|FUSION|GT|LTD|MAVERICK|MUSTANG|MUSTANG MACH-E|PROBE|RANGER|TAURUS|TAURUS X|TEMPO|THUNDERBIRD|TRANSIT|TRANSIT CONNECT|WINDSTAR",
  CHEVROLET:
    "ASTRO|ASTRO VAN|AVALANCHE|AVEO|BERETTA|BLAZER|BOLT|CAMARO|CAPRICE|CAPTIVA|CAPTIVA SPORT|CAVALIER|CELEBRITY|CITATION|COBALT|COLORADO|CORSICA|CORVETTE|CRUZE|CRUZE LIMITED|EL CAMINO|EQUINOX|EXPRESS|G-SERIES|GEO PRIZM|GMT-400|HHR|IMPALA|IMPALA LIMITED|LUMINA|MALIBU|MALIBU LIMITED|MONTE CARLO|PRIZM|S-10|S-10 PICKUP|SILVERADO|SILVERADO 1500|SILVERADO 2500|SILVERADO 3500|SONIC|SPARK|SS|SSR|SUBURBAN|SUBURBAN 1500|TAHOE|TRACKER|TRAILBLAZER|TRAVERSE|TRAX|UPLANDER|VENTURE|VENTURE APV|VOLT",
  DODGE:
    "AVENGER|CALIBER|CARAVAN|CARAVAN/GRAND CARAVAN|CHALLENGER|CHARGER|COLT|DAKOTA|DART|DAYTONA|DURANGO|DYNASTY|GRAND CARAVAN|HORNET|INTREPID|JOURNEY|MAGNUM|NEON|NITRO|OMNI|RAM|RAM 1500|RAM 2500|RAM 3500|RAM PICKUP|SHADOW|SPIRIT|STEALTH|STRATUS|VIPER",
  NISSAN:
    "200SX|240SX|300ZX|350Z|370Z|ALTIMA|ARIYA|ARMADA|CUBE|FRONTIER|GT-R|JUKE|KICKS|LEAF|MAXIMA|MURANO|NV 200|NV200|PATHFINDER|QUEST|ROGUE|ROGUE SELECT|ROGUE SPORT|SENTRA|STANZA|TITAN|VERSA|VERSA NOTE|XTERRA|Z",
  HONDA:
    "ACCORD|ACCORD CROSSTOUR|CIVIC|CIVIC SI|CLARITY|CR-V|CR-Z|CROSSTOUR|DEL SOL|ELEMENT|FIT|HR-V|INSIGHT|ODYSSEY|PASSPORT|PILOT|PRELUDE|PROLOGUE|RIDGELINE|S2000",
  TOYOTA:
    "4RUNNER|86|AVALON|BZ4X|C-HR|CAMRY|CAMRY SOLARA|CELICA|COROLLA|COROLLA CROSS|COROLLA IM|COROLLA MATRIX|CORONA|CRESSIDA|CROWN|ECHO|FJ CRUISER|GR COROLLA|GR86|GRAND HIGHLANDER|HIGHLANDER|LAND CRUISER|MATRIX|MIRAI|MR2|PASEO|PREVIA|PRIUS|PRIUS C|PRIUS PRIME|PRIUS V|RAV4|SEQUOIA|SIENNA|SOLARA|SUPRA|TACOMA|TERCEL|TUNDRA|VENZA|YARIS",
  JEEP: "CHEROKEE|COMANCHE|COMMANDER|COMPASS|GRAND CHEROKEE|GRAND CHEROKEE L|GRAND WAGONEER|LIBERTY|PATRIOT|RENEGADE|WAGONEER|WRANGLER|WRANGLER JK",
  GMC: "ACADIA|CANYON|ENVOY|G-SERIES|GMT-400|JIMMY|SAFARI|SAVANA|SIERRA|SIERRA 1500|SIERRA 2500|SIERRA 3500|SONOMA|TERRAIN|YUKON|YUKON XL|YUKON XL 1500",
  CHRYSLER:
    "200|300|300C|ASPEN|CIRRUS|CONCORDE|CROSSFIRE|FIFTH AVENUE|IMPERIAL|LEBARON|LHS|NEW YORKER|PACIFICA|PROWLER|PT CRUISER|SEBRING|TOWN & COUNTRY|TOWN AND COUNTRY|VOYAGER",
  BUICK:
    "ALLURE|CASCADA|CENTURY|ELECTRA|ENCLAVE|ENCORE|ENCORE GX|ENVISION|LACROSSE|LESABRE|LUCERNE|PARK AVENUE|RAINIER|REATTA|REGAL|RENDEZVOUS|RIVIERA|ROADMASTER|SKYLARK|TERRAZA|VERANO",
  HYUNDAI:
    "ACCENT|AZERA|ELANTRA|ELANTRA GT|ELANTRA TOURING|ENTOURAGE|EQUUS|GENESIS|GENESIS COUPE|IONIQ|KONA|PALISADE|SANTA FE|SANTA FE SPORT|SANTA FE XL|SONATA|TIBURON|TUCSON|VELOSTER|VENUE|VERACRUZ",
  KIA: "AMANTI|BORREGO|CADENZA|CARNIVAL|FORTE|K5|NIRO|OPTIMA|RIO|RONDO|SEDONA|SELTOS|SEPHIA|SORENTO|SOUL|SPECTRA|SPORTAGE|STINGER|TELLURIDE",
  PONTIAC:
    "AZTEK|BONNEVILLE|FIERO|FIREBIRD|G3|G5|G6|G8|GRAND AM|GRAND PRIX|GTO|MONTANA|MONTANA SV6|SOLSTICE|SUNBIRD|SUNFIRE|TORRENT|TRANS SPORT|VIBE",
  CADILLAC:
    "ATS|BROUGHAM|CATERA|CT4|CT5|CT6|CTS|DEVILLE|DTS|ELDORADO|ESCALADE|ESCALADE ESV|FLEETWOOD|SEVILLE|SRX|STS|XLR|XT4|XT5|XT6|XTS",
  MAZDA:
    "2|3|5|6|626|B-SERIES|CX-3|CX-30|CX-5|CX-7|CX-9|MAZDA3|MAZDA5|MAZDA6|MIATA|MILLENIA|MPV|MX-5|PROTEGE|RX-7|RX-8|TRIBUTE",
  SUBARU:
    "ASCENT|B9 TRIBECA|BAJA|BRZ|CROSSTREK|FORESTER|IMPREZA|LEGACY|OUTBACK|SVX|TRIBECA|WRX|XV CROSSTREK",
  VOLKSWAGEN:
    "ARTEON|ATLAS|BEETLE|CABRIO|CC|EOS|EUROVAN|GOLF|GTI|JETTA|PASSAT|RABBIT|ROUTAN|TAOS|TIGUAN|TOUAREG",
  LINCOLN:
    "AVIATOR|CONTINENTAL|CORSAIR|LS|MARK|MKC|MKS|MKT|MKX|MKZ|NAUTILUS|NAVIGATOR|TOWN CAR|ZEPHYR",
  MERCURY:
    "COUGAR|GRAND MARQUIS|MARAUDER|MARINER|MARQUIS|MILAN|MONTEGO|MONTEREY|MOUNTAINEER|MYSTIQUE|SABLE|TOPAZ|TRACER|VILLAGER|ZEPHYR",
};

/**
 * Curated VinPlus-group model catalog for the top high-volume makes (derived
 * from VinPlus `/api/vehicle-groups` plus observed yard literals). Used only if
 * an API-only `(year, make)` bucket ever hits the >= 100 cap.
 */
export const VINPLUS_GROUP_MODELS_BY_MAKE: Readonly<Record<string, readonly string[]>> =
  Object.fromEntries(Object.entries(RAW_GROUP_MODELS).map(([k, v]) => [k, v.split("|")]));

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

function collectSplitValues(input: {
  readonly label: "make" | "model";
  readonly exactLiterals: readonly string[];
  readonly roster: readonly RosterYearMakeModel[];
  readonly rosterMatches: (item: RosterYearMakeModel) => boolean;
  readonly apiOnlyCatalog: readonly string[];
  readonly yardPrior: readonly CensusVehicle[] | undefined;
  readonly allSourcePrior: readonly CensusVehicle[] | undefined;
  readonly priorMatches: (v: CensusVehicle) => boolean;
}): readonly string[] {
  const values = new Set<string>();
  const foldedSeen = new Set<string>();

  const add = (raw: string, skipCaseFolded: boolean) => {
    const value = raw.trim();

    if (value.length === 0) return;
    assertLiteralLength(input.label, value);
    const folded = value.toUpperCase();

    if (skipCaseFolded && foldedSeen.has(folded)) return;
    values.add(value);
    foldedSeen.add(folded);
  };

  for (const item of input.exactLiterals) add(item, false);

  if (input.roster.length > 0) {
    for (const row of input.roster) {
      if (input.rosterMatches(row)) add(row[input.label], false);
    }

    return sortVinplusStrings(values);
  }

  // API-only yards have no native roster: union the capped literals with the
  // curated VinPlus-group catalog, every value seen at this yard across ANY
  // year in priorRun, and every value seen across the source's other yards.
  for (const item of input.apiOnlyCatalog) add(item, true);

  for (const v of input.yardPrior ?? []) {
    if (input.priorMatches(v)) add(v[input.label], true);
  }

  for (const v of input.allSourcePrior ?? []) {
    if (input.priorMatches(v)) add(v[input.label], true);
  }

  return sortVinplusStrings(values);
}

/**
 * Fail-closed >= 100 split ladder:
 * 1. yearMin < yearMax -> bisect [yearMin..mid] and [mid+1..yearMax].
 * 2. yearMin === yearMax && make === null -> split by make:
 *    - two-list: native roster for that year union capped literals
 *    - API-only: capped literals union curated VinPlus-group make catalog union
 *      every make at that yard across ANY year in priorRun union every make
 *      across the source's other yards in priorRun.
 * 3. make !== null && model === null -> split by model with the same broad union.
 * 4. Leaf (year, make, model) -> null (caller fails the yard closed).
 */
export function splitCappedVinplusQuery(
  query: VinplusSearchQuery,
  roster: readonly RosterYearMakeModel[],
  capped: { readonly literalMakes: readonly string[]; readonly literalModels: readonly string[] },
  priorVehicles: readonly CensusVehicle[] | undefined,
  allSourcePriorVehicles?: readonly CensusVehicle[] | undefined,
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
    const makes = collectSplitValues({
      label: "make",
      exactLiterals: capped.literalMakes,
      roster,
      rosterMatches: (row) => row.year === query.yearMin,
      apiOnlyCatalog: VINPLUS_GROUP_MAKES,
      yardPrior: priorVehicles,
      allSourcePrior: allSourcePriorVehicles,
      priorMatches: () => true,
    });

    return makes.length > 0
      ? makes.map((make) => ({ yearMin: query.yearMin, yearMax: query.yearMax, make, model: null }))
      : null;
  }

  if (query.make !== null && query.model === null) {
    const targetMake = query.make.trim().toUpperCase();

    const models = collectSplitValues({
      label: "model",
      exactLiterals: capped.literalModels,
      roster,
      rosterMatches: (row) =>
        row.make.trim().toUpperCase() === targetMake &&
        (query.yearMin === null || row.year === query.yearMin),
      apiOnlyCatalog: VINPLUS_GROUP_MODELS_BY_MAKE[targetMake] ?? [],
      yardPrior: priorVehicles,
      allSourcePrior: allSourcePriorVehicles,
      priorMatches: (v) => v.make.trim().toUpperCase() === targetMake,
    });

    return models.length > 0 ? models.map((model) => ({ ...query, model })) : null;
  }

  return null;
}
