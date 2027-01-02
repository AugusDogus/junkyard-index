import {
  Schema,
  VehicleResult,
  documentedOverride,
  inventoryVinWithCheckDigit,
  normalizeCanonicalMake,
  type PageRequest,
  type RawRowObservation,
  type RejectedRowObservation,
  type SourceDefinition,
} from "../engine/public.ts";
import { buildWpYard, wpText } from "../platforms/wp-html.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://www.lomoca.com";
const TRUCKS_URL = `${ORIGIN}/trucks/`;
const SEARCH_URL = `${ORIGIN}/wp-json/hny/v1/products/search`;
const PAGE_SIZE = 72;

const NON_ROAD_EQUIPMENT_MAKES = new Set([
  "caterpillar",
  "john deere",
  "hyster",
  "komatsu",
  "bobcat",
  "case",
  "jcb",
  "kubota",
]);

const KNOWN_MAKE_PREFIXES: readonly (readonly [prefix: string, canonical: string])[] = [
  ["American LaFrance", "American LaFrance"],
  ["IC Corporation", "IC Corporation"],
  ["GM/Chev (HD)", "GMC"],
  ["Western Star", "Western Star"],
  ["Crane Carrier", "Crane Carrier"],
  ["Freightliner", "Freightliner"],
  ["International", "International"],
  ["Mercedes-Benz", "Mercedes-Benz"],
  ["Diamond Reo", "Diamond Reo"],
  ["Mitsubishi", "Mitsubishi"],
  ["John Deere", "John Deere"],
  ["Caterpillar", "Caterpillar"],
  ["Peterbilt", "Peterbilt"],
  ["Blue Bird", "Blue Bird"],
  ["Chevrolet", "Chevrolet"],
  ["Kenworth", "Kenworth"],
  ["Sterling", "Sterling"],
  ["Capacity", "Capacity"],
  ["WhiteGMC", "WhiteGMC"],
  ["Autocar", "Autocar"],
  ["Oshkosh", "Oshkosh"],
  ["Spartan", "Spartan"],
  ["Komatsu", "Komatsu"],
  ["Ottawa", "Ottawa"],
  ["Pierce", "Pierce"],
  ["Thomas", "Thomas"],
  ["Hyster", "Hyster"],
  ["Volvo", "Volvo"],
  ["Isuzu", "Isuzu"],
  ["Dodge", "Dodge"],
  ["Mack", "Mack"],
  ["Hino", "Hino"],
  ["Ford", "Ford"],
  ["GMC", "GMC"],
  ["Ram", "Ram"],
  ["UD", "UD"],
];

const YARD = buildWpYard({
  source: "lomoca",
  code: "york",
  name: "Lomoca Heavy Truck Parts",
  operator: "Lomoca Heavy Truck Parts",
  address: "115 Emerson Road",
  city: "York",
  state: "ON",
  postalCode: "N0A 1R0",
  phone: "905-772-5959",
  email: "truckparts@lomoca.com",
  lat: 43.00764,
  lng: -79.842432,
  websiteUrl: `${ORIGIN}/`,
  initialMinimumCount: 164,
});

const IntOrDigitString = Schema.Union([
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  Schema.String.check(Schema.isPattern(/^\d+$/u)),
]);

const SearchEnvelopeSchema = Schema.Struct({
  offset: IntOrDigitString,
  total: IntOrDigitString,
  perPage: IntOrDigitString,
  items: Schema.Array(
    Schema.Struct({
      id: IntOrDigitString,
      html: Schema.NonEmptyString,
    }),
  ),
});

const decodeSearchEnvelope = Schema.decodeUnknownSync(Schema.fromJsonString(SearchEnvelopeSchema));

type LomocaBufferedRow = readonly [
  id: string,
  url: string,
  imageUrl: string | null,
  title: string,
  stockNumber: string | null,
  vin: string | null,
];

type LomocaState = {
  readonly nonce: string;
  readonly expectedTotal: number | null;
  readonly seenIds: readonly string[];
  readonly bufferedRows: readonly LomocaBufferedRow[];
};

export interface LomocaRow {
  readonly id: string;
  readonly url: string;
  readonly imageUrl: string | null;
  readonly title: string;
  readonly stockNumber: string | null;
  readonly vin: string | null;
}

function searchPageRequest(page: number, nonce: string): PageRequest {
  return {
    key: `lomoca:page:${page}`,
    kind: "listing",
    url: `${SEARCH_URL}?object_type=truck&results_per_page=${PAGE_SIZE}&offset=${page}&orderby=date-desc`,
    expectedMime: "application/json",
    followRedirects: false,
    deferrableStatuses: [403, ...TRANSIENT_ORIGIN_STATUSES],
    extraHeaders: {
      "Accept-Language": "en-US,en;q=0.9",
      Referer: TRUCKS_URL,
      "X-WP-Nonce": nonce,
      "Cache-Control": "no-cache",
    },
    yardCode: YARD.code,
  };
}

function listingUrl(raw: string): string | null {
  const parsed = URL.parse(raw.trim(), ORIGIN);

  if (
    parsed === null ||
    parsed.protocol !== "https:" ||
    parsed.origin !== ORIGIN ||
    !/^\/trucks\/\d+\/?$/u.test(parsed.pathname)
  ) {
    return null;
  }

  parsed.hash = "";
  parsed.search = "";

  return parsed.toString();
}

function imageUrl(raw: string): string | null {
  const parsed = URL.parse(raw.trim(), ORIGIN);

  if (
    parsed === null ||
    parsed.protocol !== "https:" ||
    parsed.origin !== ORIGIN ||
    !parsed.pathname.startsWith("/wp-content/uploads/") ||
    /-10x\d+\.(?:webp|jpe?g|png)$/iu.test(parsed.pathname)
  ) {
    return null;
  }

  parsed.hash = "";

  return parsed.toString();
}

function readSpecValue(cardHtml: string, label: string): string | null {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

  const pattern = new RegExp(
    `<li\\s+class=["']specs__item["'][^>]*data-label=["']${escaped}["'][^>]*>[\\s\\S]*?<div>\\s*<span>[\\s\\S]*?<\\/span>\\s*<\\/div>\\s*<div>([\\s\\S]*?)<\\/div>\\s*<\\/li>`,
    "iu",
  );

  const match = pattern.exec(cardHtml);

  if (match?.[1] === undefined) return null;
  const decoded = wpText(match[1]);

  return decoded.length > 0 ? decoded : null;
}

function extractPhoto(cardHtml: string): string | null {
  const scope = /<picture>([\s\S]*?)<\/picture>/iu.exec(cardHtml)?.[1] ?? cardHtml;

  const dataSrcsets = [...scope.matchAll(/\bdata-srcset=["']([^"']+)["']/giu)].map(
    (m) => m[1] ?? "",
  );

  for (const candidate of dataSrcsets) {
    const firstUrl = candidate.trim().split(/\s+/u)[0] ?? "";

    if (/640x\d+\.(?:webp|jpe?g|png)$/iu.test(firstUrl)) {
      const valid = imageUrl(firstUrl);

      if (valid !== null) return valid;
    }
  }

  for (const candidate of dataSrcsets) {
    const firstUrl = candidate.trim().split(/\s+/u)[0] ?? "";
    const valid = imageUrl(firstUrl);

    if (valid !== null) return valid;
  }

  const dataSrc = /\bdata-src=["']([^"']+)["']/iu.exec(scope)?.[1];

  return dataSrc !== undefined ? imageUrl(dataSrc) : null;
}

function parseTitle(title: string) {
  const match = /^(\d{4})\s+(.+)$/u.exec(title.trim());

  if (match?.[1] === undefined || match[2] === undefined) return null;
  const rawYear = match[1];
  const year = Number(rawYear);
  const rest = match[2].trim();

  if (!Number.isInteger(year) || rest.length === 0) return null;

  const lowerRest = rest.toLowerCase();

  for (const [prefix, canonical] of KNOWN_MAKE_PREFIXES) {
    const lowerPrefix = prefix.toLowerCase();

    if (lowerRest === lowerPrefix || lowerRest.startsWith(`${lowerPrefix} `)) {
      return { rawYear, year, rawMake: canonical, model: rest.slice(prefix.length).trim() };
    }
  }

  const firstSpace = rest.indexOf(" ");

  if (firstSpace === -1) return { rawYear, year, rawMake: rest, model: "" };

  return {
    rawYear,
    year,
    rawMake: rest.slice(0, firstSpace).trim(),
    model: rest.slice(firstSpace + 1).trim(),
  };
}

function isExcludedNonVehicle(row: LomocaRow): boolean {
  const vinTrim = (row.vin ?? "").trim();

  if (/^core\s+engine$/iu.test(vinTrim) || /\bforklift\b/iu.test(vinTrim)) return true;

  if (/^\d{4}\s+core\s+engine\b/iu.test(row.title.trim())) return true;
  const parsed = parseTitle(row.title);

  return parsed !== null && NON_ROAD_EQUIPMENT_MAKES.has(parsed.rawMake.toLowerCase());
}

function cleanUsable(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();

  if (
    trimmed.length === 0 ||
    trimmed.length > 200 ||
    !/[A-Z0-9]/iu.test(trimmed) ||
    /^(?:unknown|other|n\/?a|null|none|undefined|not\s+available|[-?]+)$/iu.test(trimmed)
  ) {
    return null;
  }

  return trimmed;
}

export const LOMOCA_SOURCE: SourceDefinition<LomocaRow, LomocaState> = {
  source: "lomoca",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "wp-hny-rest",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      notReadMaxRatio: documentedOverride(0.1, "Preserve legacy 10% maximum rejection ratio."),
    },
  },
  start: () => ({
    pages: [
      {
        key: "lomoca:nonce",
        kind: "config-guard",
        url: TRUCKS_URL,
        expectedMime: "text/html",
        followRedirects: false,
        deferrableStatuses: [403, ...TRANSIENT_ORIGIN_STATUSES],
        extraHeaders: {
          "Accept-Language": "en-US,en;q=0.9",
          "Cache-Control": "no-cache",
        },
        yardCode: YARD.code,
      },
    ],
    initialState: { nonce: "", expectedTotal: null, seenIds: [], bufferedRows: [] },
  }),
  read(page, body, ctx) {
    if (page.kind === "config-guard") {
      const nonce = /"restNonce"\s*:\s*"([a-f0-9]{6,64})"/iu.exec(body.body)?.[1];

      if (nonce === undefined) {
        throw new Error("Lomoca /trucks/ page did not contain a valid public restNonce token.");
      }

      return {
        next: [searchPageRequest(1, nonce)],
        state: { nonce, expectedTotal: null, seenIds: [], bufferedRows: [] },
      };
    }

    const pageNum = Number(page.key.split(":").at(-1) ?? "0");
    const envelope = decodeSearchEnvelope(body.body);
    const offset = Number(envelope.offset);
    const total = Number(envelope.total);
    const perPage = Number(envelope.perPage);

    if (offset !== pageNum) {
      throw new Error(`Lomoca page ${pageNum} returned mismatched offset ${offset}.`);
    }

    if (perPage !== PAGE_SIZE) {
      throw new Error(`Lomoca page ${pageNum} returned unexpected perPage ${perPage}.`);
    }

    if (ctx.state.expectedTotal !== null && total !== ctx.state.expectedTotal) {
      throw new Error(
        `Lomoca total changed mid-census from ${ctx.state.expectedTotal} to ${total}.`,
      );
    }

    const totalPages = Math.ceil(total / PAGE_SIZE);

    if (pageNum > totalPages) {
      throw new Error(`Lomoca page ${pageNum} exceeds totalPages ${totalPages}.`);
    }

    const expectedCount = pageNum < totalPages ? PAGE_SIZE : total - (totalPages - 1) * PAGE_SIZE;

    if (envelope.items.length !== expectedCount) {
      throw new Error(
        `Lomoca page ${pageNum} returned ${envelope.items.length} cards; expected ${expectedCount}.`,
      );
    }

    const seenIds = new Set<string>(ctx.state.seenIds);
    const bufferedRows: LomocaBufferedRow[] = [...ctx.state.bufferedRows];

    for (const item of envelope.items) {
      const id = String(item.id);

      if (seenIds.has(id)) throw new Error(`Lomoca page ${pageNum} repeated listing id ${id}.`);
      seenIds.add(id);

      const href = /<a\s+href=["']([^"']+)["'][^>]*class=["'][^"']*\btruck-card\b[^"']*["']/iu.exec(
        item.html,
      )?.[1];

      const url = href !== undefined ? listingUrl(href) : null;

      if (url === null) {
        throw new Error(`Lomoca invalid or missing truck-card URL for listing ${id}.`);
      }

      const titleRaw =
        /<span\s+class=["']heading__heading["'][^>]*>([\s\S]*?)<\/span>/iu.exec(item.html)?.[1] ??
        "";

      const title = wpText(titleRaw);

      if (title.length === 0) {
        throw new Error(`Lomoca missing truck-card heading for listing ${id}.`);
      }

      const rawVin = readSpecValue(item.html, "VIN");

      const row: LomocaRow = {
        id,
        url,
        imageUrl: extractPhoto(item.html),
        title,
        stockNumber: readSpecValue(item.html, "Stock #"),
        vin: rawVin !== null ? rawVin.trim() : null,
      };

      if (isExcludedNonVehicle(row)) continue;

      bufferedRows.push([row.id, row.url, row.imageUrl, row.title, row.stockNumber, row.vin]);
    }

    if (pageNum < totalPages) {
      return {
        bufferedCount: envelope.items.length,
        next: [searchPageRequest(pageNum + 1, ctx.state.nonce)],
        state: {
          nonce: ctx.state.nonce,
          expectedTotal: total,
          seenIds: [...seenIds],
          bufferedRows,
        },
      };
    }

    if (seenIds.size !== total) {
      throw new Error(
        `Lomoca collected ${seenIds.size} records across ${totalPages} pages; expected ${total}.`,
      );
    }

    const allRows: LomocaRow[] = bufferedRows.map(
      ([id, url, imageUrl, title, stockNumber, vin]) => ({
        id,
        url,
        imageUrl,
        title,
        stockNumber,
        vin,
      }),
    );

    const claims = new Map<string, Set<string>>();

    for (const row of allRows) {
      const parsed = parseTitle(row.title);

      const vin =
        row.vin !== null && parsed !== null
          ? inventoryVinWithCheckDigit(row.vin, parsed.rawYear)
          : null;

      if (vin !== null && parsed !== null) {
        const claimSet = claims.get(vin) ?? new Set<string>();
        claimSet.add(
          JSON.stringify([
            parsed.rawYear,
            normalizeCanonicalMake(parsed.rawMake),
            parsed.model.toUpperCase(),
          ]),
        );
        claims.set(vin, claimSet);
      }
    }

    // Deterministic ordering across identical VINs: highest WP listing id (newest entry) first.
    const ordered = [...allRows].sort((a, b) => Number(b.id) - Number(a.id));

    const cars: RawRowObservation<LomocaRow>[] = [];
    const rejected: RejectedRowObservation[] = [];

    for (const row of ordered) {
      const parsed = parseTitle(row.title);

      const vin =
        row.vin !== null && parsed !== null
          ? inventoryVinWithCheckDigit(row.vin, parsed.rawYear)
          : null;

      if (vin !== null && (claims.get(vin)?.size ?? 0) > 1) {
        const rawMake = parsed !== null ? cleanUsable(parsed.rawMake) : null;

        rejected.push({
          yardCode: YARD.code,
          vin,
          reason: "Conflicting year/make/model claims for identical VIN.",
          context: {
            stockNumber: cleanUsable(row.stockNumber),
            partialVin: row.vin,
            year: parsed?.year ?? null,
            make: rawMake !== null ? normalizeCanonicalMake(rawMake) : null,
            model: parsed !== null ? cleanUsable(parsed.model) : null,
            detailsUrl: row.url,
          },
        });
        continue;
      }

      cars.push({
        yardCode: YARD.code,
        identityKey: row.vin ?? `listing-${row.id}`,
        row,
      });
    }

    return {
      cars,
      rejected,
      empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
      state: {
        nonce: ctx.state.nonce,
        expectedTotal: total,
        seenIds: [...seenIds],
        bufferedRows: [],
      },
    };
  },
  toVehicle(row, yard) {
    const parsed = parseTitle(row.title);

    const vin =
      row.vin !== null && parsed !== null
        ? inventoryVinWithCheckDigit(row.vin, parsed.rawYear)
        : null;

    const rawMake = parsed !== null ? cleanUsable(parsed.rawMake) : null;
    const make = rawMake !== null ? normalizeCanonicalMake(rawMake) : "";
    const model = parsed !== null ? cleanUsable(parsed.model) : null;
    const maxYear = new Date().getUTCFullYear() + 1;

    if (
      parsed === null ||
      vin === null ||
      /^([A-Z0-9])\1+$/u.test(vin) ||
      !Number.isInteger(parsed.year) ||
      parsed.year < 1886 ||
      parsed.year > maxYear ||
      make.length === 0 ||
      model === null
    ) {
      return VehicleResult.rejected(
        vin === null ? "Invalid or missing check-digit VIN." : "Invalid required YMM.",
        vin ?? undefined,
        {
          stockNumber: cleanUsable(row.stockNumber),
          partialVin: row.vin,
          year: parsed?.year ?? null,
          make: make || null,
          model,
          detailsUrl: row.url,
        },
      );
    }

    return VehicleResult.accepted({
      source: "lomoca",
      vin,
      year: parsed.year,
      make,
      model,
      sourceMake: rawMake,
      sourceModel: model,
      color: null,
      stockNumber: cleanUsable(row.stockNumber),
      imageUrl: row.imageUrl,
      availableDate: null,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? YARD.lat ?? 0,
      lng: yard.lng ?? YARD.lng ?? 0,
      section: null,
      row: null,
      space: null,
      detailsUrl: row.url,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
