import { Schema } from "effect";

export interface VinplusScope {
  yardId: string;
  yardName: string;
  sourceSystem: "crush" | "yardsmart";
  stock: RegExp;
}

const year = Schema.Int.check(Schema.isBetween({ minimum: 1886, maximum: 2100 }));
const parseYear = Schema.decodeUnknownSync(year);
const json = Schema.optionalKey(Schema.Json);
const responseOptions = { onExcessProperty: "error" } as const;

function recordSchema(scope: VinplusScope) {
  return Schema.Struct({
    stock: Schema.String.check(Schema.isPattern(scope.stock)),
    year,
    yardLocation: Schema.Literal(scope.yardName),
    sourceSystem: Schema.Literal(scope.sourceSystem),
    demo_offset_seconds: Schema.optionalKey(Schema.Null),
    recencyAnchor: json,
    vin: json,
    make: json,
    model: json,
    color: json,
    vehicleRow: json,
    dateAdded: json,
    damage_condition: json,
    daysInYard: json,
    engine: json,
    fuel_type: json,
    imageUrl: json,
    imageUrls: json,
    transmission: json,
  });
}

export type VinplusRecord = ReturnType<typeof recordSchema>["Type"];

export function vinplusOptionalText(value: Schema.Json | undefined): string | null {
  if (!Schema.is(Schema.String)(value)) return null;
  const text = value.trim();

  return !text ||
    text.length > 100 ||
    /[<>]/.test(text) ||
    [...text].some((character) => character.charCodeAt(0) < 32) ||
    /^(?:other|unknown|n\/?a|none|null|undefined|[-?]+)$/i.test(text)
    ? null
    : text;
}

export function vinplusYearQuery(
  scope: VinplusScope,
  min: number,
  max: number,
  make: string | null,
) {
  parseYear(min);
  parseYear(max);

  if (min > max) throw new Error("VinPlus year range is reversed");

  if (make !== null && (vinplusOptionalText(make) !== make || /[*%]/.test(make)))
    throw new Error("VinPlus year query requires a published literal make or explicit null");

  return {
    yard_id: scope.yardId,
    year_min: min,
    year_max: max,
    make,
    model: null,
    language: "en",
    location_id: null,
  };
}

export function parseVinplusYearSearch(
  raw: string,
  scope: VinplusScope,
  min: number,
  max: number,
  make: string | null,
) {
  const response = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({
        success: Schema.Literal(true),
        match_count: Schema.Natural.check(Schema.isLessThanOrEqualTo(10_000)),
        matches: Schema.Array(recordSchema(scope)).check(Schema.isMaxLength(10_000)),
        search_criteria: Schema.Struct({
          yard_id: Schema.Literal(scope.yardId),
          year_min: Schema.Literal(min),
          year_max: Schema.Literal(max),
          make: make === null ? Schema.Null : Schema.Literal(make),
          model: Schema.Null,
        }),
      }),
    ),
    responseOptions,
  )(raw);

  if (response.match_count !== response.matches.length)
    throw new Error(
      `VinPlus search reported ${response.match_count} matches but returned ${response.matches.length}`,
    );

  if (response.matches.some((record) => record.year < min || record.year > max))
    throw new Error("VinPlus returned a vehicle outside the requested years");

  return [...response.matches];
}

export type VinplusPair = { make: string; model: string };

export function vinplusPairQuery(scope: VinplusScope, pair: VinplusPair, location: string | null) {
  return {
    yard_id: scope.yardId,
    year_min: null,
    year_max: null,
    make: pair.make,
    model: pair.model,
    language: "en",
    location_id: location,
  };
}

export function parseVinplusPairSearch(
  raw: string,
  scope: VinplusScope,
  pair: VinplusPair,
  maximumStocks: number,
  duplicates: "reject" | "retain" = "reject",
) {
  const response = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({
        success: Schema.Literal(true),
        match_count: Schema.Natural.check(Schema.isLessThanOrEqualTo(maximumStocks)),
        matches: Schema.Array(recordSchema(scope)).check(Schema.isMaxLength(maximumStocks)),
        search_criteria: Schema.Struct({
          yard_id: Schema.Literal(scope.yardId),
          year_min: Schema.Null,
          year_max: Schema.Null,
          make: Schema.Literal(pair.make),
          model: Schema.Literal(pair.model),
        }),
      }),
    ),
    responseOptions,
  )(raw);

  if (response.match_count !== response.matches.length)
    throw new Error("VinPlus exact search count differs from the returned records.");

  if (
    duplicates === "reject" &&
    new Set(response.matches.map(({ stock }) => stock)).size !== response.matches.length
  )
    throw new Error("VinPlus exact search returned an ambiguous duplicate stock.");

  return response.matches;
}

const count = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }));

const analytics = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      success: Schema.Literal(true),
      data: Schema.Struct({
        current_count: count,
        by_year: Schema.Array(
          Schema.Struct({
            year: Schema.String.check(Schema.isPattern(/^\d{4}$/)),
            count,
          }),
        ).check(Schema.isMinLength(1), Schema.isMaxLength(215)),
      }),
    }),
  ),
  responseOptions,
);

export function parseVinplusAnalytics(raw: string) {
  const parsed = analytics(raw).data;

  const years = parsed.by_year
    .map((row) => ({ year: parseYear(Number(row.year)), count: row.count }))
    .sort((a, b) => a.year - b.year);

  if (
    new Set(years.map((row) => row.year)).size !== years.length ||
    years.reduce((sum, row) => sum + row.count, 0) !== parsed.current_count
  )
    throw new Error("VinPlus year distribution does not reconcile with its current count");

  return { count: parsed.current_count, years };
}

/** YardSmart signs public photo redirects on each search. Preserve the host, filename and order. */
function stablePhoto(value: Schema.Json | undefined) {
  return Schema.is(Schema.String)(value)
    ? value.replace(
        /^(https:\/\/api\.yardsmartapp\.com\/rails\/active_storage\/blobs\/redirect\/)[^/?#]+\/([^/?#]+)$/,
        "$1$2",
      )
    : value;
}

export function vinplusStableRecord(record: VinplusRecord) {
  const { daysInYard: _daysInYard, ...stable } = record;

  if (record.sourceSystem !== "yardsmart") return stable;

  return {
    ...stable,
    imageUrl: stablePhoto(record.imageUrl),
    imageUrls: Array.isArray(record.imageUrls)
      ? record.imageUrls.map(stablePhoto)
      : record.imageUrls,
  };
}
