import { milesBetween } from "@junkyard-index/inventory/distance";
import { SearchCard, arrivalLabel } from "@junkyard-index/inventory/search-card";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { VehicleSpecs } from "@junkyard-index/inventory/vehicle-specs";
import { YardListing } from "@junkyard-index/inventory/yard-listing";
import { searchDashboard } from "@junkyard-index/search/dashboard";
import { compileQueryWords } from "@junkyard-index/search/saved-search";
import { Clock, Effect, Match, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { resolveZipCoordinates, type ZipCoordinatesResult } from "../dashboard-location.ts";
import { readSearchVisibility } from "../search-visibility.ts";
import { StoredYardContext } from "../yard/stored-context.ts";
import { decodeYardOsVin, type VinDecodeOutcome } from "../yard-os/vin-decode.ts";
import {
  buildArrivalAlertLink,
  buildEbayFallbackLink,
  buildPartBountyLink,
  buildSearchLink,
  buildYardLink,
  resolvePublicPhotoUrl,
  type McpToolName,
} from "./links.ts";
import type { McpToolDefinition, McpToolExecutionResult } from "./protocol.ts";
import { MCP_WIDGET_URIS } from "./widgets.ts";

const MAX_MCP_RESULTS = 20;
const DEFAULT_MCP_RESULTS = 12;

const ALLOWED_SEARCH_RADII = [25, 50, 100, 250, 500] as const;

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "search_salvage_vehicles",
    title: "Search Salvage Yard Vehicles",
    description:
      "Search live salvage yard car inventory across 450+ u-pull-it, Pick-n-Pull, Pull-A-Part, LKQ, and full-service junkyards in the US and Canada. Find a donor vehicle by year, make, model, ZIP code, radius, drivetrain, transmission, engine, or trim with yard location, row number, arrival date, and photos.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: {
          type: "string",
          description: "Free-text vehicle search such as 'Honda Civic', '2012 F-150', or 'Tacoma'.",
        },
        make: {
          type: "string",
          description: "Vehicle make filter such as Honda, Toyota, Ford, or Chevrolet.",
        },
        model: {
          type: "string",
          description: "Vehicle model filter such as Civic, Camry, F-150, or Accord.",
        },
        year: {
          type: "integer",
          minimum: 1950,
          maximum: 2030,
          description: "Exact vehicle model year.",
        },
        min_year: {
          type: "integer",
          minimum: 1950,
          maximum: 2030,
          description: "Minimum vehicle model year.",
        },
        max_year: {
          type: "integer",
          minimum: 1950,
          maximum: 2030,
          description: "Maximum vehicle model year.",
        },
        zip: {
          type: "string",
          pattern: "^[0-9]{5}$",
          description: "5-digit US ZIP code to find nearby donor vehicles.",
        },
        radius_miles: {
          type: "integer",
          minimum: 10,
          maximum: 500,
          description: "Search radius in miles around the ZIP code (default 100, max 500).",
        },
        state: {
          type: "string",
          minLength: 2,
          maxLength: 2,
          description: "2-letter US state or Canadian province abbreviation such as CA, TX, or OH.",
        },
        drivetrain: {
          type: "string",
          description: "Drivetrain filter: AWD, 4WD, RWD, or FWD.",
        },
        transmission: {
          type: "string",
          description: "Transmission filter: Automatic, Manual, or CVT.",
        },
        engine: {
          type: "string",
          description:
            "Engine filter such as V6, V8+, 4-Cylinder, Turbo, Diesel, Hybrid / EV, or displacement like 3.5L.",
        },
        trim: {
          type: "string",
          description: "Vehicle trim filter such as EX-L, XLT, Si, Limited, or TRD.",
        },
        yard_type: {
          type: "string",
          enum: ["self_service", "full_service", "all"],
          description: "Yard type filter (default self_service u-pull-it yards).",
        },
        sort: {
          type: "string",
          enum: ["newest", "distance", "year_desc", "year_asc"],
          description: "Sort order (defaults to distance when zip is provided, otherwise newest).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_MCP_RESULTS,
          description: "Maximum donor vehicles to return (default 12, max 20).",
        },
      },
    },
    annotations: {
      title: "Search Salvage Yard Vehicles",
      ...READ_ONLY_ANNOTATIONS,
    },
    _meta: {
      ui: { resourceUri: MCP_WIDGET_URIS.vehicleResults },
      "openai/outputTemplate": MCP_WIDGET_URIS.vehicleResults,
      "openai/toolInvocation/invoking": "Searching live salvage yard inventory...",
      "openai/toolInvocation/invoked": "Loaded matching donor vehicles",
      "openai/widgetAccessible": true,
    },
  },
  {
    name: "find_nearby_junkyards",
    title: "Find Nearby Junkyards",
    description:
      "Find junkyards near me and u-pull-it / pull-a-part salvage yards by US ZIP code, city, or state. Returns live vehicle counts, street addresses, chain names, service types, distances, and Junkyard Index yard links.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        zip: {
          type: "string",
          pattern: "^[0-9]{5}$",
          description: "5-digit US ZIP code to find nearby salvage yards.",
        },
        city: {
          type: "string",
          description: "City name such as Phoenix, Dallas, or Columbus.",
        },
        state: {
          type: "string",
          minLength: 2,
          maxLength: 32,
          description: "2-letter state or province abbreviation (e.g. TX) or full state name.",
        },
        radius_miles: {
          type: "integer",
          minimum: 10,
          maximum: 500,
          description: "Maximum search radius in miles around the ZIP code (default 75, max 500).",
        },
        yard_type: {
          type: "string",
          enum: ["self_service", "full_service", "all"],
          description: "Filter by self-service (u-pull-it) or full-service yards (default all).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_MCP_RESULTS,
          description: "Maximum salvage yards to return (default 12, max 20).",
        },
      },
    },
    annotations: {
      title: "Find Nearby Junkyards",
      ...READ_ONLY_ANNOTATIONS,
    },
    _meta: {
      ui: { resourceUri: MCP_WIDGET_URIS.yardDirectory },
      "openai/outputTemplate": MCP_WIDGET_URIS.yardDirectory,
      "openai/toolInvocation/invoking": "Finding nearby salvage yards...",
      "openai/toolInvocation/invoked": "Found nearby salvage yards",
      "openai/widgetAccessible": true,
    },
  },
  {
    name: "get_yard_inventory",
    title: "Browse Salvage Yard Inventory",
    description:
      "Get a live inventory snapshot for a specific salvage yard or u-pull-it location by yard slug or name, with optional make, model, and year filters. Returns newest donor cars, row numbers, top makes in stock, and Junkyard Index links.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["yard"],
      properties: {
        yard: {
          type: "string",
          minLength: 2,
          maxLength: 120,
          description:
            "Yard slug (e.g. 'pick-n-pull-stockton'), path (e.g. '/junkyards/california/pick-n-pull-stockton'), or yard name (e.g. 'Pick-n-Pull Stockton').",
        },
        make: {
          type: "string",
          description: "Optional make filter such as Honda, Ford, or Toyota.",
        },
        model: {
          type: "string",
          description: "Optional model filter such as Civic, Accord, or F-150.",
        },
        year: {
          type: "integer",
          minimum: 1950,
          maximum: 2030,
          description: "Optional exact model year filter.",
        },
        min_year: {
          type: "integer",
          minimum: 1950,
          maximum: 2030,
          description: "Optional minimum model year filter.",
        },
        max_year: {
          type: "integer",
          minimum: 1950,
          maximum: 2030,
          description: "Optional maximum model year filter.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_MCP_RESULTS,
          description: "Maximum vehicles to return from this yard (default 12, max 20).",
        },
      },
    },
    annotations: {
      title: "Browse Salvage Yard Inventory",
      ...READ_ONLY_ANNOTATIONS,
    },
    _meta: {
      ui: { resourceUri: MCP_WIDGET_URIS.yardDirectory },
      "openai/outputTemplate": MCP_WIDGET_URIS.yardDirectory,
      "openai/toolInvocation/invoking": "Loading salvage yard inventory...",
      "openai/toolInvocation/invoked": "Loaded salvage yard inventory",
      "openai/widgetAccessible": true,
    },
  },
  {
    name: "decode_salvage_vin",
    title: "Decode Vehicle VIN & Match Donors",
    description:
      "Decode a 17-character vehicle VIN into Year, Make, Model, Trim, Drivetrain, Engine, and Transmission specs and count live matching donor vehicles currently sitting in salvage yards.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["vin"],
      properties: {
        vin: {
          type: "string",
          minLength: 17,
          maxLength: 24,
          description: "17-character Vehicle Identification Number (VIN).",
        },
        zip: {
          type: "string",
          pattern: "^[0-9]{5}$",
          description: "Optional 5-digit US ZIP code to check matching donor vehicles nearby.",
        },
        radius_miles: {
          type: "integer",
          minimum: 10,
          maximum: 500,
          description:
            "Optional search radius in miles when zip is supplied (default 100, max 500).",
        },
      },
    },
    annotations: {
      title: "Decode Vehicle VIN & Match Donors",
      ...READ_ONLY_ANNOTATIONS,
    },
    _meta: {
      ui: { resourceUri: MCP_WIDGET_URIS.vinDecode },
      "openai/outputTemplate": MCP_WIDGET_URIS.vinDecode,
      "openai/toolInvocation/invoking": "Decoding VIN and matching salvage donors...",
      "openai/toolInvocation/invoked": "Decoded VIN and checked live donor count",
      "openai/widgetAccessible": true,
    },
  },
];

const OptionalTrimmedString = Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120)));

const OptionalYear = Schema.optionalKey(
  Schema.Int.check(Schema.isBetween({ minimum: 1950, maximum: 2030 })),
);

const OptionalZip = Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\d{5}$/u)));

const OptionalRadius = Schema.optionalKey(
  Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 500 })),
);

const OptionalLimit = Schema.optionalKey(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_MCP_RESULTS })),
);

const OptionalYardType = Schema.optionalKey(
  Schema.Literals(["self_service", "full_service", "all"]),
);

const SearchVehiclesArgs = Schema.Struct({
  query: OptionalTrimmedString,
  make: OptionalTrimmedString,
  model: OptionalTrimmedString,
  year: OptionalYear,
  min_year: OptionalYear,
  max_year: OptionalYear,
  zip: OptionalZip,
  radius_miles: OptionalRadius,
  state: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z]{2}$/u))),
  drivetrain: OptionalTrimmedString,
  transmission: OptionalTrimmedString,
  engine: OptionalTrimmedString,
  trim: OptionalTrimmedString,
  yard_type: OptionalYardType,
  sort: Schema.optionalKey(Schema.Literals(["newest", "distance", "year_desc", "year_asc"])),
  limit: OptionalLimit,
});

const FindYardsArgs = Schema.Struct({
  zip: OptionalZip,
  city: OptionalTrimmedString,
  state: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(32))),
  radius_miles: OptionalRadius,
  yard_type: OptionalYardType,
  limit: OptionalLimit,
});

const GetYardInventoryArgs = Schema.Struct({
  yard: Schema.NonEmptyString.check(Schema.isMaxLength(120)),
  make: OptionalTrimmedString,
  model: OptionalTrimmedString,
  year: OptionalYear,
  min_year: OptionalYear,
  max_year: OptionalYear,
  limit: OptionalLimit,
});

const DecodeVinArgs = Schema.Struct({
  vin: Schema.NonEmptyString.check(Schema.isMaxLength(32)),
  zip: OptionalZip,
  radius_miles: OptionalRadius,
});

const strictDecode = { onExcessProperty: "error" } as const;

const YardContextRow = Schema.Struct({
  source: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
  context: StoredYardContext,
});

const YardVehicleRow = Schema.Struct({
  vin: Schema.NonEmptyString,
  year: Schema.Int,
  make: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  source_model: Schema.NullOr(Schema.String),
  trim: Schema.NullOr(Schema.String),
  engine: Schema.NullOr(Schema.String),
  transmission: Schema.NullOr(Schema.String),
  color: Schema.NullOr(Schema.String),
  stock_number: Schema.NullOr(Schema.String),
  section: Schema.NullOr(Schema.String),
  row: Schema.NullOr(Schema.String),
  space: Schema.NullOr(Schema.String),
  image_url: Schema.NullOr(Schema.String),
  details_url: Schema.NullOr(Schema.String),
  available_date: Schema.NullOr(Schema.String),
  observed_arrival_at: Schema.NullOr(Schema.Finite),
  first_seen_at: Schema.Finite,
  missing_since_at: Schema.NullOr(Schema.Finite),
});

const YardMakeCountRow = Schema.Struct({
  make: Schema.NonEmptyString,
  count: Schema.Int,
});

const YardMatchedCountRow = Schema.Struct({
  matched: Schema.Int,
});

const YardPathRow = Schema.Struct({
  source: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
});

export interface McpToolDeps {
  readonly ebayCampaignId?: string | null;
  readonly resolveZip?: (zip: string) => Effect.Effect<ZipCoordinatesResult>;
  readonly decodeVin?: (vin: string) => Effect.Effect<VinDecodeOutcome>;
}

function snapSearchRadius(requested: number): (typeof ALLOWED_SEARCH_RADII)[number] {
  for (const allowed of ALLOWED_SEARCH_RADII) {
    if (requested <= allowed) return allowed;
  }

  return 500;
}

function clampLimit(requested: number | undefined): number {
  if (requested === undefined) return DEFAULT_MCP_RESULTS;

  return Math.max(1, Math.min(MAX_MCP_RESULTS, requested));
}

function cleanText(raw: string | undefined): string | null {
  const trimmed = raw?.trim();

  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function formatMiles(meters: number | undefined): number | null {
  if (meters === undefined || !Number.isFinite(meters)) return null;

  return Math.round((meters / 1609.344) * 10) / 10;
}

function matchesYardServiceFilter(
  service: string | null,
  filter: "self_service" | "full_service" | "all",
): boolean {
  if (filter === "all") return true;

  const lower = (service ?? "").toLowerCase();

  if (filter === "self_service") {
    return lower.includes("self") || lower.includes("both");
  }

  return lower.includes("full") || lower.includes("both");
}

function toolError(code: string, message: string): McpToolExecutionResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
    structuredContent: { error: { code, message } },
  };
}

const lookupYardPaths = Effect.fnUntraced(function* (
  pairs: readonly { readonly source: string; readonly code: string }[],
) {
  if (pairs.length === 0) return new Map<string, string>();

  const sql = yield* SqlClient.SqlClient;
  const uniqueSources = [...new Set(pairs.map((pair) => pair.source))];
  const uniqueCodes = [...new Set(pairs.map((pair) => pair.code))];

  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(YardPathRow))(
    yield* sql`
      SELECT source, code, path
      FROM inventory.native_yard_context
      WHERE source IN ${sql.in(uniqueSources)}
        AND code IN ${sql.in(uniqueCodes)}
    `,
  );

  const map = new Map<string, string>();

  for (const row of rows) {
    map.set(`${row.source}:${row.code}`, row.path);
  }

  return map;
});

function formatSearchCardForMcp(
  card: SearchCard,
  campaign: McpToolName,
  yardPaths: ReadonlyMap<string, string>,
): Schema.JsonObject {
  const title = [card.year, card.make, card.model, card.trim].filter(Boolean).join(" ");
  const yardPath = yardPaths.get(`${card.source}:${card.locationCode}`) ?? null;
  const distanceMiles = formatMiles(card._rankingInfo?.geoDistance);
  const arrival = arrivalLabel(card.arrivalDate);
  const photoUrl = resolvePublicPhotoUrl(card.imageUrl);

  return {
    vin: VehicleKey.displayVin(card.vin) || null,
    title,
    year: card.year,
    make: card.make,
    model: card.model,
    trim: card.trim,
    color: card.color,
    engine: card.engine,
    transmission: card.transmission,
    yardName: card.locationName,
    city: card.locationCity,
    state: card.stateAbbr,
    distanceMiles,
    section: card.section,
    row: card.row,
    space: card.space,
    arrivalDate: arrival,
    photoUrl,
    yardUrl: yardPath ? buildYardLink(campaign, yardPath, "yard_card") : null,
    searchUrl: buildSearchLink(
      campaign,
      {
        query: `${card.year} ${card.make} ${card.model}`,
        yard: card.locationName,
      },
      "vehicle_card",
    ),
  };
}

const runSearchSalvageVehicles = Effect.fnUntraced(function* (
  rawArgs: Schema.Json | undefined,
  deps: McpToolDeps,
) {
  const parsed = Schema.decodeUnknownOption(SearchVehiclesArgs)(rawArgs ?? {}, strictDecode);

  if (Option.isNone(parsed)) {
    return toolError(
      "invalid_arguments",
      "Invalid search arguments. Provide filters such as query, make, model, year, min_year, max_year, zip, radius_miles (10-500), state, drivetrain, transmission, engine, trim, yard_type, sort, or limit (1-20).",
    );
  }

  const args = parsed.value;
  const limit = clampLimit(args.limit);
  const zipReader = deps.resolveZip ?? ((zip: string) => resolveZipCoordinates(zip));

  let origin: { readonly lat: number; readonly lng: number; readonly label: string } | null = null;
  let radiusMiles: number | null = null;

  if (args.zip) {
    const zipResult = yield* zipReader(args.zip);

    if (zipResult.kind === "invalid") {
      return toolError(
        "invalid_zip",
        `ZIP code ${args.zip} was not recognized as a valid 5-digit US ZIP code.`,
      );
    }

    if (zipResult.kind === "unavailable") {
      return toolError(
        "zip_lookup_unavailable",
        "Could not resolve that ZIP code right now. Retry shortly or filter by 2-letter state abbreviation.",
      );
    }

    origin = { lat: zipResult.lat, lng: zipResult.lng, label: zipResult.label || args.zip };
    radiusMiles = snapSearchRadius(args.radius_miles ?? 100);
  }

  const queryParts: string[] = [];
  const rawQuery = cleanText(args.query);
  const rawMake = cleanText(args.make);
  const rawModel = cleanText(args.model);
  const rawEngine = cleanText(args.engine);
  const rawDrivetrain = cleanText(args.drivetrain);
  const rawTransmission = cleanText(args.transmission);
  const rawTrim = cleanText(args.trim);

  if (rawQuery) queryParts.push(rawQuery);

  if (rawModel && (!rawQuery || !rawQuery.toLowerCase().includes(rawModel.toLowerCase()))) {
    queryParts.push(rawModel);
  }

  const normalizedEngines = rawEngine
    ? VehicleSpecs.normalizeEngineSpecs({ engine: rawEngine })
    : [];

  if (rawEngine && normalizedEngines.length === 0) {
    queryParts.push(rawEngine);
  }

  const params = new URLSearchParams();
  const combinedQuery = queryParts.join(" ").trim();

  if (combinedQuery) params.set("q", combinedQuery);

  if (rawMake) params.append("makes[]", rawMake);

  const minYear = args.year ?? args.min_year ?? null;
  const maxYear = args.year ?? args.max_year ?? null;

  if (minYear !== null) params.set("minYear", String(minYear));

  if (maxYear !== null) params.set("maxYear", String(maxYear));

  if (args.state) params.append("states[]", args.state.toUpperCase());

  if (rawDrivetrain) {
    const normalized = VehicleSpecs.normalizeDrivetrain(rawDrivetrain);

    if (normalized) params.append("drivetrains[]", normalized);
  }

  if (rawTransmission) {
    const normalized = VehicleSpecs.normalizeTransmissionKind(rawTransmission);

    if (normalized) params.append("transmissions[]", normalized);
  }

  for (const spec of normalizedEngines) {
    params.append("engines[]", spec);
  }

  if (rawTrim) params.append("trims[]", rawTrim);

  const yardType = args.yard_type ?? "self_service";

  if (yardType === "full_service") params.append("yardTypes[]", "full_service");
  else if (yardType === "all") params.append("yardTypes[]", "all");

  if (origin && radiusMiles !== null) {
    params.set("lat", String(origin.lat));
    params.set("lng", String(origin.lng));
    params.set("radius", String(radiusMiles));
  }

  const requestedSort = args.sort ?? (origin ? "distance" : "newest");

  const mappedSort = Match.value(requestedSort).pipe(
    Match.when("year_desc", () => "year-desc"),
    Match.when("year_asc", () => "year-asc"),
    Match.orElse((value) => value),
  );

  params.set("sort", mappedSort);

  const now = yield* Clock.currentTimeMillis;
  const visibility = yield* readSearchVisibility(now);

  const searchResult = yield* searchDashboard(
    params,
    now,
    {
      tier: "full",
      hiddenSources: visibility.hiddenSources,
      ...(visibility.hiddenYards.length ? { hiddenYards: visibility.hiddenYards } : undefined),
    },
    visibility.yardConfirmedAt,
    { includeFilterRecovery: false },
  ).pipe(
    Effect.map((page) => ({ ok: true as const, page })),
    Effect.catchTag("InvalidDashboardSearch", (error) =>
      Effect.succeed({ ok: false as const, message: error.message }),
    ),
  );

  if (!searchResult.ok) {
    return toolError("invalid_search", searchResult.message);
  }

  const rawHits = searchResult.page.hits.slice(0, limit);
  const cards: SearchCard[] = [];

  for (const hit of rawHits) {
    const decoded = Schema.decodeUnknownOption(SearchCard)(hit);

    if (Option.isSome(decoded)) cards.push(decoded.value);
  }

  const yardPaths = yield* lookupYardPaths(
    cards.map((card) => ({ source: card.source, code: card.locationCode })),
  );

  const vehicles = cards.map((card) =>
    formatSearchCardForMcp(card, "search_salvage_vehicles", yardPaths),
  );

  const subjectParts = [
    minYear && maxYear && minYear === maxYear
      ? String(minYear)
      : minYear || maxYear
        ? `${minYear ?? ""}-${maxYear ?? ""}`
        : null,
    rawMake,
    rawModel,
    !rawMake && !rawModel ? rawQuery : null,
  ].filter(Boolean);

  const vehicleSubject = subjectParts.join(" ") || "Salvage Vehicles";

  const searchUrl = buildSearchLink("search_salvage_vehicles", {
    query: combinedQuery || null,
    make: rawMake,
    minYear,
    maxYear,
    state: args.state ?? null,
    lat: origin?.lat ?? null,
    lng: origin?.lng ?? null,
    radiusMiles,
  });

  const arrivalAlertUrl = buildArrivalAlertLink("search_salvage_vehicles");
  const partBountyUrl = buildPartBountyLink("search_salvage_vehicles");

  const ebayFallbackUrl =
    searchResult.page.nbHits === 0
      ? buildEbayFallbackLink(vehicleSubject, deps.ebayCampaignId)
      : null;

  const lines: string[] = [];

  if (searchResult.page.nbHits === 0) {
    lines.push(
      `No live ${vehicleSubject} donor vehicles matched${origin ? ` within ${radiusMiles} miles of ${origin.label}` : ""}.`,
    );

    if (searchResult.page.extraFullServiceCount > 0) {
      lines.push(
        `Note: ${searchResult.page.extraFullServiceCount} additional matches exist at full-service yards (set yard_type to "all" to include them).`,
      );
    }

    lines.push(
      `- Set an Arrival Alert (7-day free trial): ${arrivalAlertUrl}`,
      `- Post a Part Bounty for a local puller: ${partBountyUrl}`,
      `- Check shipped OEM parts on eBay Motors: ${ebayFallbackUrl}`,
    );
  } else {
    lines.push(
      `Found ${searchResult.page.nbHits.toLocaleString("en-US")} live ${vehicleSubject} donor ${searchResult.page.nbHits === 1 ? "vehicle" : "vehicles"}${origin ? ` within ${radiusMiles} miles of ${origin.label}` : ""} (showing top ${vehicles.length}):`,
    );

    for (const card of cards) {
      const dist = formatMiles(card._rankingInfo?.geoDistance);
      const specs = [card.color, card.engine, card.transmission].filter(Boolean).join(", ");
      const rowBit = card.row ? `Row ${card.row}` : "Row unlisted";
      const distBit = dist !== null ? ` (${dist} mi)` : "";

      lines.push(
        `- ${card.year} ${card.make} ${card.model}${card.trim ? ` ${card.trim}` : ""} at ${card.locationName} (${card.locationCity}, ${card.stateAbbr})${distBit} | ${rowBit} | Arrived ${arrivalLabel(card.arrivalDate)}${specs ? ` | ${specs}` : ""}`,
      );
    }

    lines.push(
      "",
      `View all matches on Junkyard Index: ${searchUrl}`,
      `Set an Arrival Alert (7-day free trial): ${arrivalAlertUrl}`,
      `Need a part pulled locally? ${partBountyUrl}`,
    );
  }

  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: {
      summaryTitle: vehicleSubject,
      totalMatches: searchResult.page.nbHits,
      returnedCount: vehicles.length,
      extraFullServiceCount: searchResult.page.extraFullServiceCount,
      locationLabel: origin?.label ?? null,
      radiusMiles,
      vehicles,
      links: {
        searchUrl,
        arrivalAlertUrl,
        partBountyUrl,
        ...(ebayFallbackUrl ? { ebayFallbackUrl } : undefined),
      },
    },
  };
});

const runFindNearbyJunkyards = Effect.fnUntraced(function* (
  rawArgs: Schema.Json | undefined,
  deps: McpToolDeps,
) {
  const parsed = Schema.decodeUnknownOption(FindYardsArgs)(rawArgs ?? {}, strictDecode);

  if (Option.isNone(parsed)) {
    return toolError(
      "invalid_arguments",
      "Invalid yard search arguments. Provide zip (5-digit US ZIP), city, or state, plus optional radius_miles (10-500), yard_type, and limit (1-20).",
    );
  }

  const args = parsed.value;
  const cityFilter = cleanText(args.city);
  const stateFilter = cleanText(args.state);

  if (!args.zip && !cityFilter && !stateFilter) {
    return toolError(
      "missing_location",
      "Provide at least one location filter: zip (5-digit US ZIP), city, or state.",
    );
  }

  const limit = clampLimit(args.limit);
  const radiusMiles = args.radius_miles ?? 75;
  const yardType = args.yard_type ?? "all";
  const zipReader = deps.resolveZip ?? ((zip: string) => resolveZipCoordinates(zip));

  let origin: { readonly lat: number; readonly lng: number; readonly label: string } | null = null;

  if (args.zip) {
    const zipResult = yield* zipReader(args.zip);

    if (zipResult.kind === "invalid") {
      return toolError(
        "invalid_zip",
        `ZIP code ${args.zip} was not recognized as a valid 5-digit US ZIP code.`,
      );
    }

    if (zipResult.kind === "unavailable") {
      return toolError(
        "zip_lookup_unavailable",
        "Could not resolve that ZIP code right now. Try searching by city and state.",
      );
    }

    origin = { lat: zipResult.lat, lng: zipResult.lng, label: zipResult.label || args.zip };
  }

  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const visibility = yield* readSearchVisibility(now);

  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(YardContextRow))(
    yield* sql`
      SELECT source, code, path, context
      FROM inventory.native_yard_context
    `,
  );

  const cityLower = cityFilter?.toLowerCase() ?? null;
  const stateLower = stateFilter?.toLowerCase() ?? null;

  interface YardCandidate {
    readonly context: typeof StoredYardContext.Type;
    readonly distanceMiles: number | null;
  }

  const candidates: YardCandidate[] = [];

  for (const row of rows) {
    if (visibility.isYardHidden(row.source, row.code)) continue;

    const yard = row.context.yard;

    if (yard.dormant !== null) continue;

    if (!matchesYardServiceFilter(yard.service, yardType)) continue;

    if (stateLower) {
      const abbrMatch = yard.state.toLowerCase() === stateLower;
      const regionMatch = yard.path.region.name.toLowerCase() === stateLower;

      if (!abbrMatch && !regionMatch) continue;
    }

    if (cityLower && !yard.city.toLowerCase().includes(cityLower)) continue;

    if (origin) {
      if (yard.lat === null || yard.lng === null) continue;

      const distance = milesBetween(origin, { lat: yard.lat, lng: yard.lng });

      if (distance > radiusMiles) continue;

      candidates.push({
        context: row.context,
        distanceMiles: Math.round(distance * 10) / 10,
      });
    } else {
      candidates.push({ context: row.context, distanceMiles: null });
    }
  }

  candidates.sort((a, b) => {
    if (a.distanceMiles !== null && b.distanceMiles !== null) {
      return a.distanceMiles - b.distanceMiles || b.context.yard.count - a.context.yard.count;
    }

    return (
      b.context.yard.count - a.context.yard.count ||
      a.context.yard.name.localeCompare(b.context.yard.name)
    );
  });

  const selected = candidates.slice(0, limit);

  const yards = selected.map(({ context, distanceMiles }): Schema.JsonObject => ({
    name: context.yard.name,
    slug: context.yard.path.slug,
    chainName: context.chain?.name ?? null,
    address: context.yard.address,
    city: context.yard.city,
    state: context.yard.state,
    postalCode: context.yard.postalCode,
    phone: context.yard.phone,
    service: context.yard.service,
    vehicleCount: context.yard.count,
    distanceMiles,
    mapsUrl: context.yard.mapsUrl,
    yardUrl: buildYardLink("find_nearby_junkyards", context.yard.path.href, "yard_directory"),
  }));

  const areaLabel = origin
    ? `${origin.label} (${radiusMiles} mi radius)`
    : [cityFilter, stateFilter?.toUpperCase()].filter(Boolean).join(", ");

  const searchUrl = buildSearchLink("find_nearby_junkyards", {
    state: stateFilter && stateFilter.length === 2 ? stateFilter : null,
    lat: origin?.lat ?? null,
    lng: origin?.lng ?? null,
    radiusMiles: origin ? snapSearchRadius(radiusMiles) : null,
  });

  const arrivalAlertUrl = buildArrivalAlertLink("find_nearby_junkyards");
  const partBountyUrl = buildPartBountyLink("find_nearby_junkyards");

  const lines: string[] = [];

  if (selected.length === 0) {
    lines.push(
      `No tracked salvage yards matched ${areaLabel}. Try widening radius_miles up to 500 or browse all yards at https://junkyardindex.com/junkyards.`,
    );
  } else {
    lines.push(
      `Found ${candidates.length} salvage ${candidates.length === 1 ? "yard" : "yards"} near ${areaLabel} (showing ${selected.length}):`,
    );

    for (const item of selected) {
      const y = item.context.yard;
      const distBit = item.distanceMiles !== null ? ` (${item.distanceMiles} mi)` : "";
      const chainBit = item.context.chain ? ` [${item.context.chain.name}]` : "";
      const yardHref = buildYardLink("find_nearby_junkyards", y.path.href, "yard_list");

      lines.push(
        `- ${y.name}${chainBit} - ${y.city}, ${y.state}${distBit} | ${y.count.toLocaleString("en-US")} vehicles | ${y.service ?? "Salvage yard"} | ${yardHref}`,
      );
    }

    lines.push(
      "",
      `Search inventory near ${areaLabel}: ${searchUrl}`,
      `Set an Arrival Alert (7-day free trial): ${arrivalAlertUrl}`,
    );
  }

  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: {
      summaryTitle: `Salvage Yards near ${areaLabel}`,
      subtitle: `${candidates.length} tracked ${candidates.length === 1 ? "yard" : "yards"} matched`,
      totalYards: candidates.length,
      returnedCount: yards.length,
      locationLabel: areaLabel,
      yards,
      links: {
        searchUrl,
        arrivalAlertUrl,
        partBountyUrl,
      },
    },
  };
});

const runGetYardInventory = Effect.fnUntraced(function* (rawArgs: Schema.Json | undefined) {
  const parsed = Schema.decodeUnknownOption(GetYardInventoryArgs)(rawArgs ?? {}, strictDecode);

  if (Option.isNone(parsed)) {
    return toolError(
      "invalid_arguments",
      "Invalid yard inventory arguments. Provide yard (slug or yard name) plus optional make, model, year, min_year, max_year, and limit (1-20).",
    );
  }

  const args = parsed.value;
  const limit = clampLimit(args.limit);
  const queryYard = args.yard.trim();
  const queryLower = queryYard.toLowerCase();
  const normalizedSlug = queryLower.replace(/^\/junkyards\/[^/]+\//u, "").replace(/\/$/u, "");

  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const visibility = yield* readSearchVisibility(now);

  const allYards = yield* Schema.decodeUnknownEffect(Schema.Array(YardContextRow))(
    yield* sql`
      SELECT source, code, path, context
      FROM inventory.native_yard_context
    `,
  );

  const visibleYards = allYards.filter((row) => !visibility.isYardHidden(row.source, row.code));

  const matchedYard =
    visibleYards.find(
      (row) =>
        row.path.toLowerCase() === queryLower ||
        row.context.yard.path.slug.toLowerCase() === normalizedSlug,
    ) ??
    visibleYards.find((row) => row.context.yard.name.toLowerCase() === queryLower) ??
    visibleYards
      .filter((row) => {
        const yard = row.context.yard;
        const haystack = `${yard.name} ${yard.city} ${yard.state} ${yard.path.slug}`.toLowerCase();

        return haystack.includes(queryLower);
      })
      .sort((a, b) => b.context.yard.count - a.context.yard.count)[0];

  if (!matchedYard) {
    return toolError(
      "yard_not_found",
      `Could not find a tracked salvage yard matching "${queryYard}". Try find_nearby_junkyards with a ZIP code or state to discover exact yard names and slugs.`,
    );
  }

  const yard = matchedYard.context.yard;
  const makeFilter = cleanText(args.make);
  const modelFilter = cleanText(args.model);
  const minYear = args.year ?? args.min_year ?? null;
  const maxYear = args.year ?? args.max_year ?? null;

  const modelPattern = modelFilter
    ? `%${modelFilter.replaceAll("%", "").replaceAll("_", "")}%`
    : null;

  const modelTerms = modelFilter
    ? (modelFilter.toLocaleLowerCase("en-US").match(/[a-z0-9]+/gu) ?? []).slice(0, 20)
    : [];

  const compiledModel = modelTerms.length > 0 ? compileQueryWords(modelTerms) : null;
  const modelHasLexemePunctuation = modelFilter !== null && /[./]/u.test(modelFilter);

  const buildModelClause = (useFallback: boolean) => {
    if (modelPattern === null) return null;

    if (!compiledModel || compiledModel.exactWords.length === 0) {
      return sql`(model ILIKE ${modelPattern} OR coalesce(source_model, '') ILIKE ${modelPattern})`;
    }

    if (useFallback) {
      const dlFallbackGuards = compiledModel.dlUnits
        .filter((unit) => unit.spaced)
        .map((unit) => {
          const extraLetters = Math.max(0, 3 - unit.suffix.length);
          const suffixCode = `${unit.suffix}${extraLetters > 0 ? `[a-z]{0,${extraLetters}}` : ""}`;
          const reverseModelPattern = `(^|[^a-z0-9])${suffixCode}(?:[ -]+class)?[ -]+${unit.digits}([^0-9]|$)`;
          const shortCodePattern = `(^|[^a-z0-9])${suffixCode}([^a-z0-9]|$)`;
          const digitsOnly = `(${unit.digits} | -${unit.digits})`;

          return sql`NOT (
            coalesce(model, '') ~* ${reverseModelPattern}
            OR coalesce(source_model, '') ~* ${reverseModelPattern}
            OR (
              NOT (
                to_tsvector('simple', coalesce(model, '')) @@ to_tsquery('simple', ${digitsOnly})
                OR to_tsvector('simple', coalesce(source_model, '')) @@ to_tsquery('simple', ${digitsOnly})
              )
              AND (
                coalesce(model, '') ~* ${shortCodePattern}
                OR coalesce(source_model, '') ~* ${shortCodePattern}
              )
            )
          )`;
        });

      const fallbackQuery = compiledModel.partialWords.join(" & ");

      const perFieldWords = sql`(to_tsvector('simple', coalesce(model, '')) @@ to_tsquery('simple', ${fallbackQuery})
        OR to_tsvector('simple', coalesce(source_model, '')) @@ to_tsquery('simple', ${fallbackQuery}))`;

      return dlFallbackGuards.length > 0
        ? sql`(${perFieldWords} AND ${sql.and(dlFallbackGuards)})`
        : perFieldWords;
    }

    let exactClause;

    if (compiledModel.dlUnits.length > 0) {
      const dlIndices = new Set(compiledModel.dlUnits.map((unit) => unit.index));
      const otherExact = compiledModel.exactWords.filter((_, idx) => !dlIndices.has(idx));

      const dlChecks = compiledModel.dlUnits.map((unit) => {
        const digitsOnly = `(${unit.digits} | -${unit.digits})`;
        const forward = `(${digitsOnly} <-> ${unit.suffix})`;
        const reverse = `(${unit.suffix} <-> ${digitsOnly})`;

        return sql`(
          to_tsvector('simple', coalesce(model, '')) @@ to_tsquery('simple', ${unit.joinedExact})
          OR to_tsvector('simple', coalesce(source_model, '')) @@ to_tsquery('simple', ${unit.joinedExact})
          OR (
            NOT (to_tsvector('simple', coalesce(model, '')) @@ to_tsquery('simple', ${reverse}))
            AND NOT (to_tsvector('simple', coalesce(source_model, '')) @@ to_tsquery('simple', ${reverse}))
            AND (
              to_tsvector('simple', coalesce(model, '')) @@ to_tsquery('simple', ${forward})
              OR to_tsvector('simple', coalesce(source_model, '')) @@ to_tsquery('simple', ${forward})
            )
          )
        )`;
      });

      const parts = [
        ...(otherExact.length > 0
          ? [
              sql`(to_tsvector('simple', coalesce(model, '')) @@ to_tsquery('simple', ${otherExact.join(" & ")})
                OR to_tsvector('simple', coalesce(source_model, '')) @@ to_tsquery('simple', ${otherExact.join(" & ")}))`,
            ]
          : []),
        ...dlChecks,
      ];

      exactClause = sql.and(parts);
    } else {
      const exactQuery = compiledModel.exactWords.join(" & ");

      exactClause = sql`(to_tsvector('simple', coalesce(model, '')) @@ to_tsquery('simple', ${exactQuery})
        OR to_tsvector('simple', coalesce(source_model, '')) @@ to_tsquery('simple', ${exactQuery}))`;
    }

    if (!compiledModel.hasCodeUnit || modelHasLexemePunctuation) {
      return sql`(model ILIKE ${modelPattern} OR coalesce(source_model, '') ILIKE ${modelPattern} OR (${exactClause}))`;
    }

    return exactClause;
  };

  const baseFilters = [
    sql`source = ${matchedYard.source}`,
    sql`location_code = ${matchedYard.code}`,
    sql`missing_since_at IS NULL`,
    ...(makeFilter ? [sql`lower(make) = lower(${makeFilter})`] : []),
    ...(minYear !== null ? [sql`year >= ${minYear}`] : []),
    ...(maxYear !== null ? [sql`year <= ${maxYear}`] : []),
  ];

  const exactModelClause = buildModelClause(false);
  const filterSql = sql.and([...baseFilters, ...(exactModelClause ? [exactModelClause] : [])]);

  const hasModelFallback =
    compiledModel !== null &&
    compiledModel.partialWords.some((word, index) => word !== compiledModel.exactWords[index]);

  const runYardVehicleQuery = (whereSql: ReturnType<typeof sql.and>) =>
    Effect.all(
      [
        sql`
          SELECT count(*)::int AS matched
          FROM inventory.vehicle
          WHERE ${whereSql}
        `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(YardMatchedCountRow)))),
        sql`
          SELECT
            vin, year, make, model, source_model, trim, engine, transmission, color,
            stock_number, section, "row", space, image_url, details_url,
            available_date, observed_arrival_at::double precision AS observed_arrival_at,
            first_seen_at::double precision AS first_seen_at,
            missing_since_at::double precision AS missing_since_at
          FROM inventory.vehicle
          WHERE ${whereSql}
          ORDER BY coalesce(observed_arrival_at, first_seen_at) DESC, year DESC, vin ASC
          LIMIT ${limit}
        `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(YardVehicleRow)))),
      ],
      { concurrency: "unbounded" },
    );

  const [[initialMatchedRows, initialVehicleRows], topMakesRows] = yield* Effect.all(
    [
      runYardVehicleQuery(filterSql),
      sql`
        SELECT make, count(*)::int AS count
        FROM inventory.vehicle
        WHERE source = ${matchedYard.source}
          AND location_code = ${matchedYard.code}
          AND missing_since_at IS NULL
          AND make <> ''
        GROUP BY make
        ORDER BY count DESC, make ASC
        LIMIT 10
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(YardMakeCountRow)))),
    ],
    { concurrency: "unbounded" },
  );

  let matchedRows = initialMatchedRows;
  let vehicleRows = initialVehicleRows;

  if ((matchedRows[0]?.matched ?? 0) === 0 && hasModelFallback) {
    const fallbackModelClause = buildModelClause(true);

    if (fallbackModelClause) {
      [matchedRows, vehicleRows] = yield* runYardVehicleQuery(
        sql.and([...baseFilters, fallbackModelClause]),
      );
    }
  }

  const matchedCount = matchedRows[0]?.matched ?? vehicleRows.length;
  const yardUrl = buildYardLink("get_yard_inventory", yard.path.href, "yard_snapshot");

  const searchUrl = buildSearchLink("get_yard_inventory", {
    query: modelFilter,
    make: makeFilter,
    minYear,
    maxYear,
    yard: yard.name,
  });

  const arrivalAlertUrl = buildArrivalAlertLink("get_yard_inventory");
  const partBountyUrl = buildPartBountyLink("get_yard_inventory");

  const vehicles = vehicleRows.map((row): Schema.JsonObject => {
    const normalized = YardListing.vehicle(row);

    const arrivalDate = new Date(normalized.addedAt).toLocaleDateString("en-US", {
      timeZone: "UTC",
      month: "short",
      day: "numeric",
      year: "numeric",
    });

    return {
      vin: VehicleKey.displayVin(row.vin),
      title: normalized.title,
      year: normalized.year,
      make: normalized.make,
      model: normalized.model,
      trim: normalized.trim,
      color: normalized.color,
      engine: normalized.engine,
      transmission: row.transmission,
      section: normalized.section,
      row: normalized.row,
      space: normalized.space,
      arrivalDate,
      photoUrl: resolvePublicPhotoUrl(normalized.imageUrl),
    };
  });

  const filterSummary = [
    minYear && maxYear && minYear === maxYear
      ? String(minYear)
      : minYear || maxYear
        ? `${minYear ?? ""}-${maxYear ?? ""}`
        : null,
    makeFilter,
    modelFilter,
  ]
    .filter(Boolean)
    .join(" ");

  const lines: string[] = [
    `${yard.name} (${yard.city}, ${yard.state}) currently lists ${yard.count.toLocaleString("en-US")} live vehicles${filterSummary ? `, with ${matchedCount} matching "${filterSummary}"` : ""}.`,
  ];

  if (topMakesRows.length > 0) {
    lines.push(
      `Top makes in stock: ${topMakesRows.map((item) => `${item.make} (${item.count})`).join(", ")}.`,
    );
  }

  for (const row of vehicleRows) {
    const normalized = YardListing.vehicle(row);
    const rowBit = normalized.row ? `Row ${normalized.row}` : "Row unlisted";

    lines.push(
      `- ${normalized.title} | ${rowBit}${normalized.color ? ` | ${normalized.color}` : ""}${normalized.engine ? ` | ${normalized.engine}` : ""}`,
    );
  }

  lines.push(
    "",
    `Browse full yard inventory: ${yardUrl}`,
    `Set an Arrival Alert for ${yard.name}: ${arrivalAlertUrl}`,
    `Need a part pulled locally? ${partBountyUrl}`,
  );

  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: {
      summaryTitle: filterSummary ? `${filterSummary} at ${yard.name}` : yard.name,
      subtitle: `${yard.city}, ${yard.state} - ${matchedCount} matching of ${yard.count} live vehicles`,
      yard: {
        name: yard.name,
        slug: yard.path.slug,
        chainName: matchedYard.context.chain?.name ?? null,
        address: yard.address,
        city: yard.city,
        state: yard.state,
        postalCode: yard.postalCode,
        phone: yard.phone,
        service: yard.service,
        totalVehicles: yard.count,
        mapsUrl: yard.mapsUrl,
        yardUrl,
      },
      matchedCount,
      topMakes: topMakesRows.map((item) => ({ make: item.make, count: item.count })),
      vehicles,
      links: {
        yardUrl,
        searchUrl,
        arrivalAlertUrl,
        partBountyUrl,
      },
    },
  };
});

const runDecodeSalvageVin = Effect.fnUntraced(function* (
  rawArgs: Schema.Json | undefined,
  deps: McpToolDeps,
) {
  const parsed = Schema.decodeUnknownOption(DecodeVinArgs)(rawArgs ?? {}, strictDecode);

  if (Option.isNone(parsed)) {
    return toolError(
      "invalid_arguments",
      "Provide a 17-character VIN string and optional 5-digit US zip and radius_miles (10-500).",
    );
  }

  const args = parsed.value;
  const decodeFn = deps.decodeVin ?? ((vin: string) => decodeYardOsVin(vin));
  const outcome = yield* decodeFn(args.vin);

  if (!outcome.ok) {
    return toolError(outcome.body.code, outcome.body.error);
  }

  const decoded = outcome.result;
  const zipReader = deps.resolveZip ?? ((zip: string) => resolveZipCoordinates(zip));

  let origin: { readonly lat: number; readonly lng: number; readonly label: string } | null = null;
  let radiusMiles: number | null = null;

  if (args.zip) {
    const zipResult = yield* zipReader(args.zip);

    if (zipResult.kind === "invalid") {
      return toolError(
        "invalid_zip",
        `ZIP code ${args.zip} was not recognized as a valid 5-digit US ZIP code.`,
      );
    }

    if (zipResult.kind === "ok") {
      origin = { lat: zipResult.lat, lng: zipResult.lng, label: zipResult.label || args.zip };
      radiusMiles = snapSearchRadius(args.radius_miles ?? 100);
    }
  }

  const params = new URLSearchParams();
  params.set("q", decoded.model);
  params.append("makes[]", decoded.make);
  params.set("minYear", String(Math.max(1950, decoded.year - 2)));
  params.set("maxYear", String(decoded.year + 2));
  params.append("yardTypes[]", "all");

  if (origin && radiusMiles !== null) {
    params.set("lat", String(origin.lat));
    params.set("lng", String(origin.lng));
    params.set("radius", String(radiusMiles));
    params.set("sort", "distance");
  } else {
    params.set("sort", "newest");
  }

  const now = yield* Clock.currentTimeMillis;
  const visibility = yield* readSearchVisibility(now);

  const donorSearch = yield* searchDashboard(
    params,
    now,
    {
      tier: "full",
      hiddenSources: visibility.hiddenSources,
      ...(visibility.hiddenYards.length ? { hiddenYards: visibility.hiddenYards } : undefined),
    },
    visibility.yardConfirmedAt,
    { includeFilterRecovery: false },
  ).pipe(Effect.orElseSucceed(() => ({ nbHits: 0, extraFullServiceCount: 0, hits: [] })));

  const sampleCards: SearchCard[] = [];

  for (const hit of donorSearch.hits.slice(0, 6)) {
    const card = Schema.decodeUnknownOption(SearchCard)(hit);

    if (Option.isSome(card)) sampleCards.push(card.value);
  }

  const yardPaths = yield* lookupYardPaths(
    sampleCards.map((card) => ({ source: card.source, code: card.locationCode })),
  );

  const sampleDonors = sampleCards.map((card) =>
    formatSearchCardForMcp(card, "decode_salvage_vin", yardPaths),
  );

  const vehicleLabel = [decoded.year, decoded.make, decoded.model, decoded.trim]
    .filter(Boolean)
    .join(" ");

  const searchUrl = buildSearchLink("decode_salvage_vin", {
    query: decoded.model,
    make: decoded.make,
    minYear: Math.max(1950, decoded.year - 2),
    maxYear: decoded.year + 2,
    lat: origin?.lat ?? null,
    lng: origin?.lng ?? null,
    radiusMiles,
  });

  const arrivalAlertUrl = buildArrivalAlertLink("decode_salvage_vin");
  const partBountyUrl = buildPartBountyLink("decode_salvage_vin");

  const ebayFallbackUrl =
    donorSearch.nbHits === 0
      ? buildEbayFallbackLink(
          `${decoded.year} ${decoded.make} ${decoded.model}`,
          deps.ebayCampaignId,
        )
      : null;

  const specLines = [
    `Decoded VIN ${decoded.vin}: ${vehicleLabel}`,
    `- Year/Make/Model: ${decoded.year} ${decoded.make} ${decoded.model}`,
    ...(decoded.trim ? [`- Trim: ${decoded.trim}`] : []),
    ...(decoded.driveType ? [`- Drivetrain: ${decoded.driveType}`] : []),
    ...(decoded.engine ? [`- Engine: ${decoded.engine}`] : []),
    ...(decoded.transmission ? [`- Transmission: ${decoded.transmission}`] : []),
    ...(decoded.bodyClass ? [`- Body: ${decoded.bodyClass}`] : []),
    ...(decoded.fuelType ? [`- Fuel: ${decoded.fuelType}`] : []),
    `- Matching live donors (${decoded.year - 2}-${decoded.year + 2} ${decoded.make} ${decoded.model}${origin ? ` within ${radiusMiles} mi of ${origin.label}` : ""}): ${donorSearch.nbHits.toLocaleString("en-US")}`,
    "",
    `Browse matching donors on Junkyard Index: ${searchUrl}`,
    `Set an Arrival Alert (7-day free trial): ${arrivalAlertUrl}`,
    `Post a Part Bounty: ${partBountyUrl}`,
    ...(ebayFallbackUrl ? [`Check shipped OEM parts on eBay Motors: ${ebayFallbackUrl}`] : []),
  ];

  return {
    content: [{ type: "text", text: specLines.join("\n") }],
    structuredContent: {
      vin: decoded.vin,
      decoded: {
        vin: decoded.vin,
        year: decoded.year,
        make: decoded.make,
        model: decoded.model,
        trim: decoded.trim,
        driveType: decoded.driveType,
        engine: decoded.engine,
        transmission: decoded.transmission,
        bodyClass: decoded.bodyClass,
        fuelType: decoded.fuelType,
        checkDigitValid: decoded.checkDigitValid,
        source: decoded.source,
      },
      liveDonorCount: donorSearch.nbHits,
      yearRange: {
        minYear: Math.max(1950, decoded.year - 2),
        maxYear: decoded.year + 2,
      },
      locationLabel: origin?.label ?? null,
      radiusMiles,
      sampleDonors,
      links: {
        searchUrl,
        arrivalAlertUrl,
        partBountyUrl,
        ...(ebayFallbackUrl ? { ebayFallbackUrl } : undefined),
      },
    },
  };
});

export const executeMcpTool = Effect.fnUntraced(function* (
  toolName: string,
  rawArgs: Schema.Json | undefined,
  deps: McpToolDeps = {},
) {
  if (toolName === "search_salvage_vehicles") {
    return yield* runSearchSalvageVehicles(rawArgs, deps);
  }

  if (toolName === "find_nearby_junkyards") {
    return yield* runFindNearbyJunkyards(rawArgs, deps);
  }

  if (toolName === "get_yard_inventory") {
    return yield* runGetYardInventory(rawArgs);
  }

  if (toolName === "decode_salvage_vin") {
    return yield* runDecodeSalvageVin(rawArgs, deps);
  }

  return null;
});
