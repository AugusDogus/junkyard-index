import type { FixtureVehicle } from "./fixture";

/**
 * Answers Algolia search requests from the canned fixture, so the walkthrough
 * spends no searches. It honors the query, facet and numeric filters, the
 * `filters` expression, the sort replica, page, hitsPerPage, facets and
 * attributesToRetrieve roughly as Algolia does, so results change when the
 * buyer searches, filters, sorts or pages. It is not Algolia's ranking.
 */

/** One search as the page asked for it, for the report. */
export type MockQuery = {
  indexName: string;
  query: string;
  page: number;
  hitsPerPage: number;
  nbHits: number;
  facetFilters: unknown;
  numericFilters: unknown;
  filters: string;
};

type Params = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Legacy requests send params as a query string; v5 sends them inline. */
function readParams(request: Record<string, unknown>): Params {
  const { params, ...inline } = request;
  if (typeof params !== "string")
    return isRecord(params) ? { ...inline, ...params } : inline;
  const decoded: Record<string, unknown> = { ...inline };
  for (const [key, value] of new URLSearchParams(params)) {
    try {
      decoded[key] = JSON.parse(value);
    } catch {
      decoded[key] = value;
    }
  }
  return decoded;
}

function int(value: unknown, fallback: number): number {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isInteger(parsed) && parsed >= 0
    ? parsed
    : fallback;
}

function words(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

const SEARCHABLE = [
  "year",
  "make",
  "makeAliases",
  "model",
  "sourceMake",
  "sourceModel",
  "trim",
  "color",
  "vin",
  "stockNumber",
] as const;

function searchableWords(vehicle: FixtureVehicle): Set<string> {
  const found = new Set<string>();
  for (const key of SEARCHABLE)
    for (const value of [vehicle.record[key]].flat())
      if (typeof value === "string" || typeof value === "number")
        for (const word of words(String(value))) found.add(word);
  return found;
}

/** Every word must prefix a word of the vehicle; `-word` must not. */
function matchesQuery(vehicle: FixtureVehicle, query: string): boolean {
  const vocabulary = [...searchableWords(vehicle)];
  const hasPrefix = (word: string) =>
    vocabulary.some((known) => known.startsWith(word));
  for (const token of query.replaceAll('"', " ").split(/\s+/)) {
    if (!token) continue;
    const negated = token.startsWith("-") && token.length > 1;
    const tokenWords = words(negated ? token.slice(1) : token);
    if (tokenWords.length === 0) continue;
    const matched = tokenWords.every(hasPrefix);
    if (negated ? matched : !matched) return false;
  }
  return true;
}

function attributeValues(
  vehicle: FixtureVehicle,
  attribute: string,
): unknown[] {
  if (attribute === "_geoloc.lat") return [vehicle.lat];
  if (attribute === "_geoloc.lng") return [vehicle.lng];
  return [vehicle.record[attribute]].flat();
}

function equalsFacet(
  vehicle: FixtureVehicle,
  attribute: string,
  value: string,
): boolean {
  const wanted = value.toLowerCase();
  return attributeValues(vehicle, attribute).some(
    (actual) =>
      (typeof actual === "string" ||
        typeof actual === "number" ||
        typeof actual === "boolean") &&
      String(actual).toLowerCase() === wanted,
  );
}

function compareNumber(
  actual: number,
  operator: string,
  expected: number,
): boolean {
  switch (operator) {
    case ">=":
      return actual >= expected;
    case "<=":
      return actual <= expected;
    case ">":
      return actual > expected;
    case "<":
      return actual < expected;
    case "!=":
      return actual !== expected;
    default:
      return actual === expected;
  }
}

function numericMatches(vehicle: FixtureVehicle, condition: string): boolean {
  const range = /^\s*([\w.]+)\s*:\s*(-?[\d.]+)\s+TO\s+(-?[\d.]+)\s*$/.exec(
    condition,
  );
  if (range) {
    const [, attribute = "", low = "", high = ""] = range;
    return attributeValues(vehicle, attribute).some(
      (value) =>
        typeof value === "number" &&
        value >= Number(low) &&
        value <= Number(high),
    );
  }
  const match = /^\s*([\w.]+)\s*(>=|<=|!=|>|<|=)\s*(-?[\d.]+)\s*$/.exec(
    condition,
  );
  if (!match) return true;
  const [, attribute = "", operator = "=", expected = "0"] = match;
  return attributeValues(vehicle, attribute).some(
    (value) =>
      typeof value === "number" &&
      compareNumber(value, operator, Number(expected)),
  );
}

/** `[a, [b, c]]` means a AND (b OR c); `attr:-value` negates. */
function matchesFacetFilters(
  vehicle: FixtureVehicle,
  filters: unknown,
): boolean {
  const list =
    typeof filters === "string"
      ? [filters]
      : Array.isArray(filters)
        ? filters
        : [];
  return list.every((entry) => {
    const options = Array.isArray(entry) ? entry : [entry];
    if (options.length === 0) return true;
    return options.some((option) => {
      if (typeof option !== "string") return true;
      const separator = option.indexOf(":");
      if (separator < 0) return true;
      const attribute = option.slice(0, separator);
      const raw = option.slice(separator + 1);
      return raw.startsWith("-")
        ? !equalsFacet(vehicle, attribute, raw.slice(1))
        : equalsFacet(vehicle, attribute, raw.replace(/^\\-/, "-"));
    });
  });
}

function matchesNumericFilters(
  vehicle: FixtureVehicle,
  filters: unknown,
): boolean {
  const list =
    typeof filters === "string"
      ? filters.split(",")
      : Array.isArray(filters)
        ? filters
        : [];
  return list.every((entry) => {
    const options = Array.isArray(entry) ? entry : [entry];
    if (options.length === 0) return true;
    return options.some(
      (option) => typeof option !== "string" || numericMatches(vehicle, option),
    );
  });
}

type Token =
  | { kind: "open" | "close" | "and" | "or" | "not" }
  | { kind: "condition"; text: string };

function tokenize(expression: string): Token[] {
  const tokens: Token[] = [];
  const pattern =
    /\s*(\(|\)|\bAND\b|\bOR\b|\bNOT\b|[\w.]+\s*(?:>=|<=|!=|>|<|=)\s*-?[\d.]+|[\w.]+\s*:\s*(?:"(?:[^"\\]|\\.)*"|-?[\d.]+\s+TO\s+-?[\d.]+|[^\s()]+))/gy;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(expression)) !== null) {
    const text = (match[1] ?? "").trim();
    if (text === "(") tokens.push({ kind: "open" });
    else if (text === ")") tokens.push({ kind: "close" });
    else if (text === "AND") tokens.push({ kind: "and" });
    else if (text === "OR") tokens.push({ kind: "or" });
    else if (text === "NOT") tokens.push({ kind: "not" });
    else tokens.push({ kind: "condition", text });
    if (pattern.lastIndex >= expression.length) break;
  }
  return tokens;
}

function evaluateCondition(vehicle: FixtureVehicle, text: string): boolean {
  const facet = /^([\w.]+)\s*:\s*(?:"((?:[^"\\]|\\.)*)"|([^\s()]+))$/.exec(
    text,
  );
  if (facet && !/\sTO\s/.test(text)) {
    const [, attribute = "", quoted, bare] = facet;
    const value = (quoted ?? bare ?? "").replace(/\\(.)/g, "$1");
    // A bare number may be a numeric equality on a numeric attribute.
    return equalsFacet(vehicle, attribute, value);
  }
  return numericMatches(vehicle, text);
}

/**
 * Evaluates Algolia's `filters` syntax: conditions joined by AND, OR, NOT
 * and parentheses. Anything it cannot read counts as a match, so an unknown
 * clause widens results instead of hiding them.
 */
function matchesFilterExpression(
  vehicle: FixtureVehicle,
  expression: string,
): boolean {
  const tokens = tokenize(expression);
  let index = 0;
  const peek = () => tokens[index];
  const orExpression = (): boolean => {
    let value = andExpression();
    while (peek()?.kind === "or") {
      index += 1;
      const right = andExpression();
      value = value || right;
    }
    return value;
  };
  const andExpression = (): boolean => {
    let value = unary();
    while (peek()?.kind === "and") {
      index += 1;
      const right = unary();
      value = value && right;
    }
    return value;
  };
  const unary = (): boolean => {
    const token = peek();
    if (!token) return true;
    index += 1;
    if (token.kind === "not") return !unary();
    if (token.kind === "open") {
      const value = orExpression();
      if (peek()?.kind === "close") index += 1;
      return value;
    }
    if (token.kind === "condition")
      return evaluateCondition(vehicle, token.text);
    return true;
  };
  return tokens.length === 0 ? true : orExpression();
}

function distanceMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = radians(lat2 - lat1);
  const dLng = radians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(a));
}

function readOrigin(params: Params): { lat: number; lng: number } | null {
  const value = params.aroundLatLng;
  if (typeof value !== "string") return null;
  const [lat, lng] = value.split(",").map(Number);
  return lat !== undefined &&
    lng !== undefined &&
    Number.isFinite(lat) &&
    Number.isFinite(lng)
    ? { lat, lng }
    : null;
}

type Ranked = { vehicle: FixtureVehicle; distance: number | null };

function sortFor(
  indexName: string,
  origin: boolean,
): (a: Ranked, b: Ranked) => number {
  const byNewest = (a: Ranked, b: Ranked) =>
    b.vehicle.arrivalDateKnown - a.vehicle.arrivalDateKnown ||
    b.vehicle.availableDateTs - a.vehicle.availableDateTs;
  if (indexName.endsWith("vehicles_newest")) return byNewest;
  if (indexName.endsWith("vehicles_oldest"))
    return (a, b) =>
      b.vehicle.arrivalDateKnown - a.vehicle.arrivalDateKnown ||
      a.vehicle.availableDateTs - b.vehicle.availableDateTs;
  if (indexName.endsWith("vehicles_year_desc"))
    return (a, b) => b.vehicle.year - a.vehicle.year;
  if (indexName.endsWith("vehicles_year_asc"))
    return (a, b) => a.vehicle.year - b.vehicle.year;
  if (origin) return (a, b) => (a.distance ?? 0) - (b.distance ?? 0);
  return byNewest;
}

function facetNames(value: unknown): string[] {
  const names =
    typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  return names.filter((name): name is string => typeof name === "string");
}

const ALL_FACETS = [
  "color",
  "locationName",
  "make",
  "source",
  "state",
  "yardTypes",
  "year",
];

function countFacets(
  vehicles: readonly FixtureVehicle[],
  names: string[],
  limit: number,
) {
  const facets: Record<string, Record<string, number>> = {};
  const stats: Record<
    string,
    { min: number; max: number; avg: number; sum: number }
  > = {};
  for (const name of names.includes("*") ? ALL_FACETS : names) {
    const counts = new Map<string, number>();
    const numbers: number[] = [];
    for (const vehicle of vehicles)
      for (const value of attributeValues(vehicle, name)) {
        if (typeof value === "number") numbers.push(value);
        if (typeof value === "string" || typeof value === "number")
          counts.set(String(value), (counts.get(String(value)) ?? 0) + 1);
      }
    facets[name] = Object.fromEntries(
      [...counts]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, limit),
    );
    if (numbers.length > 0) {
      const sum = numbers.reduce((total, value) => total + value, 0);
      stats[name] = {
        min: Math.min(...numbers),
        max: Math.max(...numbers),
        avg: sum / numbers.length,
        sum,
      };
    }
  }
  return { facets, stats };
}

function pick(record: Readonly<Record<string, unknown>>, attributes: unknown) {
  if (!Array.isArray(attributes) || attributes.includes("*"))
    return { ...record };
  const picked: Record<string, unknown> = { objectID: record.objectID };
  for (const attribute of attributes)
    if (typeof attribute === "string" && attribute in record)
      picked[attribute] = record[attribute];
  return picked;
}

/** One Algolia search result for one request. */
export function answerSearch(
  vehicles: readonly FixtureVehicle[],
  request: Record<string, unknown>,
): { result: Record<string, unknown>; logged: MockQuery } {
  const params = readParams(request);
  const indexName =
    typeof request.indexName === "string" ? request.indexName : "vehicles";
  const query = typeof params.query === "string" ? params.query : "";
  const filters = typeof params.filters === "string" ? params.filters : "";
  const hitsPerPage = Math.min(int(params.hitsPerPage, 20), 1000);
  const page = int(params.page, 0);
  const origin = readOrigin(params);
  const radius =
    typeof params.aroundRadius === "number" ? params.aroundRadius : null;

  const matched: Ranked[] = [];
  for (const vehicle of vehicles) {
    if (!matchesQuery(vehicle, query)) continue;
    if (!matchesFacetFilters(vehicle, params.facetFilters)) continue;
    if (!matchesNumericFilters(vehicle, params.numericFilters)) continue;
    if (filters && !matchesFilterExpression(vehicle, filters)) continue;
    const distance = origin
      ? distanceMeters(origin.lat, origin.lng, vehicle.lat, vehicle.lng)
      : null;
    if (distance !== null && radius !== null && distance > radius) continue;
    matched.push({ vehicle, distance });
  }
  matched.sort(sortFor(indexName, origin !== null));

  const nbHits = matched.length;
  const start = page * hitsPerPage;
  const hits = matched
    .slice(start, start + hitsPerPage)
    .map(({ vehicle, distance }) => ({
      ...pick(vehicle.record, params.attributesToRetrieve),
      ...(params.getRankingInfo === true && distance !== null
        ? {
            _rankingInfo: {
              geoDistance: Math.round(distance),
              geoPrecision: 1,
            },
          }
        : {}),
    }));
  const { facets, stats } = countFacets(
    matched.map(({ vehicle }) => vehicle),
    facetNames(params.facets),
    int(params.maxValuesPerFacet, 100),
  );
  return {
    result: {
      hits,
      nbHits,
      page,
      nbPages: hitsPerPage === 0 ? 0 : Math.ceil(nbHits / hitsPerPage),
      hitsPerPage,
      exhaustiveNbHits: true,
      exhaustiveFacetsCount: true,
      exhaustive: { nbHits: true, facetsCount: true, typo: true },
      processingTimeMS: 1,
      query,
      params: new URLSearchParams({ query }).toString(),
      index: indexName,
      facets,
      ...(Object.keys(stats).length > 0 ? { facets_stats: stats } : {}),
      renderingContent: {},
    },
    logged: {
      indexName,
      query,
      page,
      hitsPerPage,
      nbHits,
      facetFilters: params.facetFilters ?? null,
      numericFilters: params.numericFilters ?? null,
      filters,
    },
  };
}

/**
 * The response for any Algolia URL and body: multi-query searches, single
 * index queries and facet value searches. Anything else gets an empty 200,
 * so the page sees a quiet answer, never the network.
 */
export function answerAlgoliaRequest(
  vehicles: readonly FixtureVehicle[],
  url: URL,
  body: unknown,
): { status: number; json: Record<string, unknown>; queries: MockQuery[] } {
  const path = url.pathname;
  if (/\/1\/indexes\/\*\/queries$/.test(path)) {
    const requests =
      isRecord(body) && Array.isArray(body.requests) ? body.requests : [];
    const answers = requests
      .filter(isRecord)
      .map((request) => answerSearch(vehicles, request));
    return {
      status: 200,
      json: { results: answers.map(({ result }) => result) },
      queries: answers.map(({ logged }) => logged),
    };
  }
  const facetSearch = /\/1\/indexes\/([^/]+)\/facets\/([^/]+)\/query$/.exec(
    path,
  );
  if (facetSearch) {
    const facet = decodeURIComponent(facetSearch[2] ?? "");
    const params = isRecord(body) ? readParams(body) : {};
    const facetQuery =
      typeof params.facetQuery === "string"
        ? params.facetQuery.toLowerCase()
        : "";
    const { facets } = countFacets(vehicles, [facet], 1000);
    const facetHits = Object.entries(facets[facet] ?? {})
      .filter(([value]) => value.toLowerCase().startsWith(facetQuery))
      .slice(0, 10)
      .map(([value, count]) => ({ value, highlighted: value, count }));
    return {
      status: 200,
      json: { facetHits, exhaustiveFacetsCount: true, processingTimeMS: 1 },
      queries: [],
    };
  }
  const single = /\/1\/indexes\/([^/*]+)\/query$/.exec(path);
  if (single) {
    const params = isRecord(body) ? body : {};
    const { result, logged } = answerSearch(vehicles, {
      ...params,
      indexName: decodeURIComponent(single[1] ?? "vehicles"),
    });
    return { status: 200, json: result, queries: [logged] };
  }
  return { status: 200, json: {}, queries: [] };
}

// A trailing dot names the same host, so it must not slip past.
const ALGOLIA_HOST = /(^|\.)(algolia\.net|algolianet\.com|algolia\.io)\.?$/i;

/** Whether a request goes to Algolia (search, insights or any other API host). */
export function isAlgoliaHost(url: URL): boolean {
  return ALGOLIA_HOST.test(url.hostname);
}
