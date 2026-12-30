import { VehicleName } from "./vehicle-name.ts";

export type ConsumerModel = {
  make: string;
  model: string;
  year?: number | null;
  series?: string | null;
  series2?: string | null;
  trim?: string | null;
  driveType?: string | null;
  electrificationLevel?: string | null;
  sourceModel?: string | null;
};

const key = (name: string) => name.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Explicit consumer-name aliases, scoped to a make. No platform-code guessing. */
const NAMES = new Map(
  Object.entries({
    CHEVROLET: { S10PICKUP: "S-10", ASTROVAN: "Astro" },
    TOYOTA: { COROLLAMATRIX: "Matrix", CAMRYSOLARA: "Solara" },
  }).map(([make, aliases]) => [make, new Map(Object.entries<string>(aliases))] as const),
);

const SOURCE_NAMES = new Map(
  Object.entries({
    FORD: {
      F150NEW: "F-150",
      F150OLD: "F-150",
      TFORD150: "F-150",
      VFORD150: "F-150",
      TRUCKF150: "F-150",
      PICKUPF150: "F-150",
      TRANSIT15: "Transit 150",
      TRANSIT25: "Transit 250",
      TRANSIT35: "Transit 350",
    },
    CHEVROLET: {
      SILVRDO15: "Silverado 1500",
      SILVRDO25: "Silverado 2500",
      SILVRDO35: "Silverado 3500",
      EXPRESS15: "Express 1500",
      EXPRESS25: "Express 2500",
      EXPRESS35: "Express 3500",
      EXPRESS45: "Express 4500",
    },
    GMC: {
      SAVANA15: "Savana 1500",
      SAVANA25: "Savana 2500",
      SAVANA35: "Savana 3500",
      SAVANA45: "Savana 4500",
    },
    SCION: { TCSCION: "tC", XASCION: "xA", XBSCION: "xB", XDSCION: "xD" },
  }).map(([make, aliases]) => [make, new Map(Object.entries<string>(aliases))] as const),
);

const RATINGS = new Map(
  Object.entries({
    "1500": "1500",
    "150012TON": "1500",
    "12TON": "1500",
    "12TONNOMINAL": "1500",
    "2500": "2500",
    "250034TON": "2500",
    "34TON": "2500",
    "34TONNOMINAL": "2500",
    "3500": "3500",
    "35001TON": "3500",
    "1TON": "3500",
    "1TONNOMINAL": "3500",
    "1500HD": "1500HD",
    "2500HD": "2500HD",
    "3500HD": "3500HD",
    "4500": "4500",
    "4500CUTAWAY": "4500 Cutaway",
  }),
);

const RATED_GM_MODELS = new Set([
  "SILVERADO",
  "SIERRA",
  "SUBURBAN",
  "EXPRESS",
  "SAVANA",
  "YUKONXL",
]);

const RATED_DODGE_RAM_MODELS = new Set(["RAM", "RAMVAN", "RAMWAGON", "RAMCHASSISCAB"]);

// Generic family labels yards append to a base model name ("Ram Pickup",
// "Transit Van", "Mark Series"), plus distinct sub-models that should never be
// glued onto a VIN-settled full-size rating ("Transit Connect" -> not "Transit 150 Connect").
const IGNORED_RATED_SUFFIXES = new Set([
  "SERIES",
  "PICKUP",
  "VAN",
  "TRUCK",
  "GENERATION",
  "CONNECT",
  "COURIER",
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sourceSuffixAfterBase(source: string, base: string): string | null {
  const prefix = escapeRegExp(base).replace(/\s+/g, "[\\s-]+");
  const match = new RegExp(`^${prefix}(?:\\s+|[-/])(.+)$`, "i").exec(source);

  return match?.[1]?.trim() ?? null;
}

function gmSeriesRating(series: string | null | undefined): string | undefined {
  const trimmed = series?.trim();

  if (!trimmed) return undefined;

  const exact = RATINGS.get(key(trimmed));

  if (exact) return exact;

  // Unambiguous GM van/SUV series qualifiers (e.g. "2500 Cargo", "3500 Cutaway",
  // "1500 (1/2 Ton) Luxury", "Denali 1500 (1/2 Ton)"). Reject slash/comma lists.
  if (/[/,]/u.test(trimmed) && !/\b(?:1\/2|3\/4)\s*ton\b/iu.test(trimmed)) return undefined;

  const qualified =
    /^(1500|2500|3500)(?:\s*(HD))?\s+(?:Cargo|Passenger|Cutaway)\b/iu.exec(trimmed) ??
    /^(?:Denali\s+)?(1500|2500|3500)\s*\(\s*(?:1\/2|3\/4|1)\s*Ton\s*\)(?:\s+Luxury)?$/iu.exec(
      trimmed,
    );

  if (!qualified?.[1]) return undefined;

  return qualified[2] ? `${qualified[1]}HD` : qualified[1];
}

function dodgeRamRating(modelKey: string, series: string | null | undefined): string | undefined {
  const trimmed = series?.trim();

  if (!trimmed) return undefined;

  // Exact numeric rating ("1500", "2500", "3500", "3500W", "4500", "5500") or
  // Dodge chassis-prefixed rating ("DR (1500)", "DJ (2500)", "D1 (3500)").
  const numeric =
    /^(1500|2500|3500|4500|5500)W?$/iu.exec(trimmed) ??
    /^[A-Z][A-Z0-9]\s*\(\s*(1500|2500|3500)\s*\)$/iu.exec(trimmed);

  if (numeric?.[1]) return numeric[1];

  if (modelKey === "RAMVAN" || modelKey === "RAMWAGON") {
    const bSeries = /^(B(?:150|250|350))$/iu.exec(trimmed);

    if (bSeries?.[1]) return bSeries[1].toUpperCase();
  }

  return undefined;
}

function fordTransitRating(series: string | null | undefined): string | undefined {
  const trimmed = series?.trim();

  if (!trimmed) return undefined;

  const match = /^(150|250|350)(?:\s+(HD))?$/iu.exec(trimmed);

  if (!match?.[1]) return undefined;

  return match[2] ? `${match[1]} HD` : match[1];
}

function lincolnMarkGeneration(input: ConsumerModel): string | undefined {
  for (const field of [input.series, input.series2, input.trim]) {
    const match = /^(IV|V|VI|VII|VIII)$/iu.exec(field?.trim() ?? "");

    if (match?.[1]) return match[1].toUpperCase();
  }

  // NHTSA vPIC omits series/trim generation on 1981-1995 Lincoln Marks; these
  // generations never overlapped in model year (Mark LT uses model "Mark LT").
  const year = input.year;

  if (year !== null && year !== undefined && Number.isInteger(year)) {
    if (year >= 1981 && year <= 1983) return "VI";

    if (year >= 1984 && year <= 1992) return "VII";

    if (year >= 1993 && year <= 1998) return "VIII";
  }

  return undefined;
}

function freightlinerSeriesRating(
  modelKey: string,
  series: string | null | undefined,
): string | undefined {
  const trimmed = series?.trim();

  if (!trimmed) return undefined;

  if (modelKey === "COLUMBIA") {
    const match = /^(112|120)$/u.exec(trimmed);

    return match?.[1];
  }

  if (modelKey === "M2") {
    const match = /^(106|112)\b/u.exec(trimmed);

    return match?.[1];
  }

  return undefined;
}

const CIVIC_VARIANTS = new Map(
  Object.entries({
    HYBRID: "Hybrid",
    SI: "Si",
    SIR: "SiR",
    TYPER: "Type R",
    GX: "GX",
    NATURALGAS: "Natural Gas",
  }),
);

function withoutYear(name: string): string {
  return name.replace(/\s+(\d{4})$/, (suffix, year: string) =>
    Number(year) >= 1981 && Number(year) <= 2100 ? "" : suffix,
  );
}

function ratedModel(
  base: string,
  rating: string | undefined,
  source: string | null,
  ratingPattern: RegExp = /(?:1500|2500|3500|4500|5500)(?:\s*HD)?/i,
  strictSuffix = false,
): string {
  if (!rating) return source && key(source).startsWith(key(base)) ? source : base;
  // Keep Classic/HD and unknown source variants even when their words precede
  // the rating. A contradictory source rating cannot override the clean VIN.
  const sourceRating = source?.match(ratingPattern)?.[0];

  if (
    source &&
    key(source).startsWith(key(base)) &&
    (!sourceRating || key(sourceRating).replace(/HD$/, "") === key(rating).replace(/HD$/, ""))
  ) {
    const suffix = key(source).slice(key(base).length);

    if (suffix && suffix !== key(rating)) {
      if (!sourceRating) {
        if (IGNORED_RATED_SUFFIXES.has(suffix)) return `${base} ${rating}`;

        if (strictSuffix) {
          const tail = sourceSuffixAfterBase(source, base);

          if (!tail || /^\d+(?:\s|$)/.test(tail) || IGNORED_RATED_SUFFIXES.has(key(tail)))
            return `${base} ${rating}`;

          return `${base} ${rating} ${tail}`;
        }

        return `${base} ${rating} ${source.slice(base.length).trim()}`;
      }

      return rating.endsWith("HD") && !key(sourceRating).endsWith("HD")
        ? source.replace(sourceRating, rating)
        : source;
    }
  }

  return `${base} ${rating}`;
}

function resolve(input: ConsumerModel): string {
  const make = VehicleName.makeKey(input.make) ?? key(input.make);

  const base = VehicleName.display(VehicleName.modelName(input.make, input.model));

  const modelKey = key(base);
  const sourceName = input.sourceModel?.trim();

  const normalizedSource = sourceName
    ? VehicleName.display(VehicleName.modelName(input.make, sourceName))
    : null;

  const sourceAlias = sourceName ? SOURCE_NAMES.get(make)?.get(key(sourceName)) : undefined;

  const aliasRating = sourceAlias?.match(/\b(\d{3,4})\b/)?.[1];

  const decodedRatings = [input.series, input.series2].flatMap((series) => {
    const rating = series?.trim().match(/^(\d{3,4})(?=\s|\(|HD|$)/i)?.[1];

    return rating ? [rating] : [];
  });

  // Even an unfamiliar decoded series rules out a contradictory yard alias.
  const conflictingAlias =
    aliasRating !== undefined && decodedRatings.some((rating) => rating !== aliasRating);

  const source =
    sourceName && !conflictingAlias
      ? withoutYear(
          sourceAlias ??
            NAMES.get(make)?.get(key(normalizedSource ?? "")) ??
            normalizedSource ??
            sourceName,
        )
      : null;

  let result = NAMES.get(make)?.get(modelKey) ?? base;
  const gm = make === "CHEVROLET" || make === "GMC";

  const primaryRating = gmSeriesRating(input.series);
  const rating = primaryRating ?? gmSeriesRating(input.series2);

  const legacyGmRating =
    RATINGS.has(key(input.series ?? "")) ||
    (primaryRating === undefined && RATINGS.has(key(input.series2 ?? "")));

  if (gm && (modelKey === "RCONVENTIONAL" || modelKey === "VCONVENTIONAL")) {
    // Chevrolet and GMC used different rating names for these platforms.
    // Keep the consumer label until a specific alias can explain it.
    return source || base;
  }

  if (gm && (modelKey === "SILVERADOHD" || modelKey === "SIERRAHD")) {
    const family = base.replace(/\s*HD$/i, "");
    const sourceRating = source?.match(/(?:2500|3500)(?:\s*HD)?/i)?.[0];
    const specificRating = rating ?? sourceRating;

    return specificRating
      ? ratedModel(family, `${key(specificRating).replace(/HD$/, "")}HD`, source)
      : source && key(source) !== key(family)
        ? source
        : base;
  }

  if (gm && (["GMT400", "CKPICKUP"].includes(modelKey) || RATED_GM_MODELS.has(modelKey))) {
    // Labels not in this table are intentionally not interpreted as ratings.
    if (modelKey === "GMT400" || modelKey === "CKPICKUP") {
      const drive = input.driveType?.toUpperCase();

      const prefix =
        drive === "4X2" ? "C" : drive === "4WD/4-WHEEL DRIVE/4X4" || drive === "4X4" ? "K" : "C/K ";

      if (rating) {
        if (prefix === "C/K " && source && new RegExp(`^[CK]${rating}$`).test(key(source)))
          return source;

        return `${prefix}${rating}`;
      }

      // A source's C/K distinction is useful when vPIC supplies no series.
      return source || "C/K Pickup";
    }

    // 2001 GMC Sierra C3 was badged "Sierra C3" (not "Sierra 1500 C3"), and
    // /cars/gmc/sierra-c3 has no retired redirect.
    if (make === "GMC" && modelKey === "SIERRA" && source && key(source) === "SIERRAC3") {
      return source;
    }

    return ratedModel(
      base,
      rating,
      source,
      /(?:1500|2500|3500|4500|5500)(?:\s*HD)?/i,
      !legacyGmRating,
    );
  }

  if (make === "DODGE" && RATED_DODGE_RAM_MODELS.has(modelKey)) {
    const ramRating =
      dodgeRamRating(modelKey, input.series) ?? dodgeRamRating(modelKey, input.series2);

    return ratedModel(
      base,
      ramRating,
      source,
      /(?:1500|2500|3500|4500|5500|B150|B250|B350)(?:\s*HD)?/i,
      true,
    );
  }

  if (make === "LINCOLN" && modelKey === "MARK") {
    const generation = lincolnMarkGeneration(input);

    if (generation) result = `${base} ${generation}`;
  }

  if (make === "FORD" && modelKey === "TRANSIT") {
    const transitRating = fordTransitRating(input.series) ?? fordTransitRating(input.series2);

    return ratedModel(base, transitRating, source, /(?:150|250|350)(?:\s*HD)?/i, true);
  }

  if (
    make === "FORD" &&
    /^F(?:250|350|450|550)$/.test(modelKey) &&
    /super duty/i.test(`${input.series ?? ""} ${input.series2 ?? ""} ${input.trim ?? ""}`)
  )
    result = `${base} Super Duty`;

  if (make === "FREIGHTLINER" && (modelKey === "COLUMBIA" || modelKey === "M2")) {
    const flRating =
      freightlinerSeriesRating(modelKey, input.series) ??
      freightlinerSeriesRating(modelKey, input.series2);

    return ratedModel(base, flRating, source, /\b(?:106|112|120)\b/i, true);
  }

  if (make === "HONDA" && modelKey === "CIVIC") {
    const variant = [
      input.series,
      input.series2,
      input.trim,
      source && key(source).startsWith("CIVIC") ? key(source).slice(5) : null,
    ].flatMap((value) => {
      const name = CIVIC_VARIANTS.get(key(value ?? ""));

      return name ? [name] : [];
    })[0];

    if (variant) result = `${base} ${variant}`;
    else if (/\b(?:HEV|PHEV|hybrid)\b/i.test(input.electrificationLevel ?? ""))
      result = `${base} Hybrid`;
  }

  // Preserve a more specific source name within the same family when vPIC
  // has not explained that distinction. A source typo in another family
  // cannot override a clean VIN identity. Year suffixes are not variants.
  if (
    source &&
    key(source).startsWith(key(result)) &&
    key(source) !== key(result) &&
    source.length > result.length
  )
    return source;

  return result;
}

export const ConsumerModel = { resolve } as const;
