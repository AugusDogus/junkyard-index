import {
  inventoryVin,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  Schema,
  VehicleResult,
  YardService,
  type PageRequest,
  type RawRowObservation,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";
import { decodeHtmlEntities, decodeJsonBody } from "../platforms/json-rest.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://tearapart.com";
const INVENTORY_URL = `${ORIGIN}/inventory/`;
const PRICES_URL = `${ORIGIN}/price-list/`;
const EXPECTED_PLUGIN_PATH = "tap-inventory-search-system";

const PLACEHOLDER_IMAGE_URL =
  "https://tearapart.com/inventory-photos/resized-images/coming-soon-150x113.png";

const BOOTSTRAP_RE =
  /var\s+sif_ajax_object\s*=\s*\{"sif_ajax_url":"([^"]+)","sif_ajax_nonce":"([^"]+)","sif_plugin_url":"([^"]+)"\}/u;

const OPTION_RE = /<option\s+value="([^"]*)"[^>]*>([\s\S]*?)<\/option>/giu;
const IMG_SRC_RE = /<img[^>]+src=["']([^"']+)["']/iu;
const COUNT_RE = /\b([\d,]+)\b\s*-\s*result\(s\)\s*found/iu;

const TapProductSchema = Schema.Struct({
  yard_city: Schema.String,
  stocknumber: Schema.String,
  iyear: Schema.String,
  make: Schema.String,
  model: Schema.String,
  vehicle_row: Schema.optionalKey(Schema.UndefinedOr(Schema.String)),
  yard_in_date: Schema.optionalKey(Schema.UndefinedOr(Schema.String)),
  color: Schema.String,
  vin: Schema.String,
  image_url: Schema.String,
});

const TapSearchResponseSchema = Schema.Struct({
  success: Schema.Boolean,
  message: Schema.String,
  products: Schema.Array(TapProductSchema),
});

type TapState = {
  readonly ajaxUrl: string | null;
  readonly nonce: string | null;
};

const TEARAPART_YARDS: readonly YardDefinition[] = [
  {
    code: "SALT LAKE CITY",
    name: "Tear-A-Part - Salt Lake City",
    operator: "Tear-A-Part",
    address: "652 S. Redwood Rd",
    city: "Salt Lake City",
    state: "UT",
    stateName: "Utah",
    postalCode: "84104",
    lat: 40.7535,
    lng: -111.94,
    websiteUrl: INVENTORY_URL,
    phone: "801-886-2345",
    email: null,
    service: YardService.resolve("tearapart", "SALT LAKE CITY"),
    initialMinimumCount: 1,
  },
  {
    code: "OGDEN",
    name: "Tear-A-Part - Ogden",
    operator: "Tear-A-Part",
    address: "763 W 12th St",
    city: "Ogden",
    state: "UT",
    stateName: "Utah",
    postalCode: "84404",
    lat: 41.2437,
    lng: -112.0035,
    websiteUrl: INVENTORY_URL,
    phone: "801-564-6960",
    email: null,
    service: YardService.resolve("tearapart", "OGDEN"),
    initialMinimumCount: 1,
  },
];

const KNOWN_YARD_CODES = new Set(TEARAPART_YARDS.map((yard) => yard.code));

interface TapBootstrap {
  readonly ajaxUrl: string;
  readonly nonce: string;
}

function ajaxPostRequest(input: {
  readonly key: string;
  readonly kind: PageRequest["kind"];
  readonly ajaxUrl: string;
  readonly expectedMime: PageRequest["expectedMime"];
  readonly allowedContentTypes?: readonly string[] | undefined;
  readonly formData: Readonly<Record<string, string>>;
  readonly yardCode?: string | undefined;
}): PageRequest {
  return {
    key: input.key,
    kind: input.kind,
    url: input.ajaxUrl,
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: new URLSearchParams(input.formData).toString(),
    expectedMime: input.expectedMime,
    deferrableStatuses: [...TRANSIENT_ORIGIN_STATUSES],
    allowedContentTypes:
      input.allowedContentTypes !== undefined ? [...input.allowedContentTypes] : undefined,
    extraHeaders: {
      "X-Requested-With": "XMLHttpRequest",
      Referer: input.ajaxUrl,
    },
    yardCode: input.yardCode,
  };
}

function parseBootstrap(html: string): TapBootstrap {
  const match = BOOTSTRAP_RE.exec(html);
  const rawAjaxUrl = match?.[1];
  const nonce = match?.[2];
  const rawPluginUrl = match?.[3];

  if (!rawAjaxUrl || !nonce || !rawPluginUrl) {
    throw new Error("Tear-A-Part inventory bootstrap payload (sif_ajax_object) missing.");
  }

  const ajaxUrl = rawAjaxUrl.replaceAll("\\/", "/");
  const pluginUrl = rawPluginUrl.replaceAll("\\/", "/");

  if (!pluginUrl.includes(EXPECTED_PLUGIN_PATH)) {
    throw new Error(
      `Tear-A-Part bootstrap plugin mismatch: expected "${EXPECTED_PLUGIN_PATH}" in "${pluginUrl}".`,
    );
  }

  const parsed = URL.parse(ajaxUrl);

  if (parsed === null || parsed.origin !== ORIGIN) {
    throw new Error(`Tear-A-Part ajaxUrl "${ajaxUrl}" moved off ${ORIGIN}.`);
  }

  return { ajaxUrl: parsed.href, nonce };
}

function parseStoreOptions(html: string): readonly string[] {
  const stores: string[] = [];

  for (const match of html.matchAll(OPTION_RE)) {
    const value = decodeHtmlEntities(match[1] ?? "").trim();

    if (value.length > 0 && value !== "Any") stores.push(value);
  }

  return stores;
}

function extractImageUrl(rawHtml: string): string | null {
  const url = IMG_SRC_RE.exec(rawHtml)?.[1]?.trim() || null;

  return url === PLACEHOLDER_IMAGE_URL ? null : url;
}

function parseStatedCount(messageHtml: string): number | null {
  const text = messageHtml
    .replace(/<[^>]+>/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

  const raw = COUNT_RE.exec(text)?.[1];

  if (raw === undefined) return null;
  const count = Number.parseInt(raw.replaceAll(",", ""), 10);

  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

export const TEARAPART_SOURCE: SourceDefinition<typeof TapProductSchema.Type, TapState> = {
  source: "tearapart",
  identityMode: "vin-or-yard-id",
  yards: { kind: "static", yards: TEARAPART_YARDS },
  site: {
    baseUrl: ORIGIN,
    platform: "tap-inventory",
    transport: "http",
    userAgentProfile: "bot",
  },
  start: () => ({
    pages: [
      {
        key: "tap:bootstrap",
        kind: "directory",
        url: INVENTORY_URL,
        expectedMime: "text/html",
        deferrableStatuses: [...TRANSIENT_ORIGIN_STATUSES],
      },
    ],
    initialState: { ajaxUrl: null, nonce: null },
  }),
  read(page, body, ctx) {
    if (page.key === "tap:bootstrap") {
      const { ajaxUrl, nonce } = parseBootstrap(body.body);

      return {
        next: [
          ajaxPostRequest({
            key: "tap:stores",
            kind: "directory",
            ajaxUrl,
            expectedMime: "text/html",
            formData: {
              action: "sif_get_stores",
              sif_verify_request: nonce,
            },
          }),
        ],
        state: { ajaxUrl, nonce },
      };
    }

    if (page.key === "tap:stores") {
      const { ajaxUrl, nonce } = ctx.state;

      if (ajaxUrl === null || nonce === null) {
        throw new Error("Tear-A-Part missing bootstrap ajaxUrl or nonce.");
      }

      const stores = parseStoreOptions(body.body);

      if (stores.length === 0) {
        throw new Error("Tear-A-Part sif_get_stores returned no concrete stores.");
      }

      for (const store of stores) {
        if (!KNOWN_YARD_CODES.has(store)) {
          throw new Error(`Tear-A-Part returned unconfigured store "${store}".`);
        }
      }

      return {
        next: stores.map((store) =>
          ajaxPostRequest({
            key: `tap:store:${store}`,
            kind: "listing",
            ajaxUrl,
            expectedMime: "application/json",
            allowedContentTypes: ["text/html"],
            yardCode: store,
            formData: {
              action: "sif_search_products",
              sif_verify_request: nonce,
              sif_form_field_store: store,
              sif_form_field_make: "Any",
              sif_form_field_model: "Any",
              "sorting[key]": "iyear",
              "sorting[state]": "0",
              "sorting[type]": "int",
            },
          }),
        ),
        state: ctx.state,
      };
    }

    const yardCode = page.yardCode;

    if (yardCode === undefined) {
      throw new Error(`Tear-A-Part listing page "${page.key}" missing yardCode.`);
    }

    const response = decodeJsonBody(body, TapSearchResponseSchema, `Tear-A-Part store ${yardCode}`);

    if (!response.success) {
      throw new Error(
        `Tear-A-Part store ${yardCode} returned success=false: ${response.message || "unknown error"}.`,
      );
    }

    const expectedCity = yardCode.trim().toUpperCase();

    for (const product of response.products) {
      const actualCity = product.yard_city.trim().toUpperCase();

      if (actualCity !== expectedCity) {
        throw new Error(
          `Tear-A-Part store "${yardCode}" returned vehicle from yard_city "${product.yard_city}"; refusing cross-yard misattribution.`,
        );
      }
    }

    const statedCount = parseStatedCount(response.message);

    if (statedCount === null) {
      throw new Error(
        `Tear-A-Part store "${yardCode}" response missing "result(s) found" count in message "${response.message}".`,
      );
    }

    const seenRealVins = new Set<string>();
    let repeatedVinCount = 0;

    const cars: RawRowObservation<typeof TapProductSchema.Type>[] = response.products.map(
      (product, index) => {
        const rawVin = product.vin.trim();
        const year = Number.parseInt(product.iyear.trim(), 10);
        const make = normalizeCanonicalMake(product.make);
        const model = product.model.trim();

        const canonical =
          rawVin.length > 0 && Number.isFinite(year) && year > 0
            ? inventoryVin(rawVin, String(year))
            : null;

        const validRealVin =
          canonical !== null && !/^([A-Z0-9])\1+$/u.test(canonical) ? canonical : null;

        if (validRealVin !== null && make.length > 0 && model.length > 0) {
          if (seenRealVins.has(validRealVin)) {
            repeatedVinCount += 1;
          } else {
            seenRealVins.add(validRealVin);
          }
        }

        return {
          yardCode,
          identityKey: canonical ?? product.stocknumber.trim() ?? `row-${index}`,
          row: product,
        };
      },
    );

    return {
      cars,
      claimedTotal: { scope: "yard", count: Math.max(0, statedCount - repeatedVinCount) },
      state: ctx.state,
    };
  },
  toVehicle(product, yard) {
    const rawVin = product.vin.trim();
    const year = Number.parseInt(product.iyear.trim(), 10);
    const make = normalizeCanonicalMake(product.make);
    const model = product.model.trim();

    const canonicalVin =
      rawVin.length > 0 && Number.isFinite(year) && year > 0
        ? inventoryVin(rawVin, String(year))
        : null;

    const stockNumber = product.stocknumber.trim() || null;

    const ctx = {
      stockNumber,
      partialVin: rawVin || null,
      year: Number.isFinite(year) ? year : null,
      make: make || null,
      model: model || null,
    };

    if (
      (canonicalVin === null && stockNumber === null) ||
      !Number.isFinite(year) ||
      year <= 0 ||
      make.length === 0 ||
      model.length === 0
    ) {
      return VehicleResult.rejected(
        canonicalVin === null && stockNumber === null
          ? "Invalid or missing VIN and stock number."
          : "Invalid YMM.",
        canonicalVin ?? undefined,
        ctx,
      );
    }

    const displayVin = canonicalVin ?? (rawVin.length > 0 ? rawVin : (stockNumber ?? ""));

    return VehicleResult.accepted({
      source: "tearapart",
      vin: displayVin,
      year,
      make,
      model,
      color: normalizeCanonicalColor(product.color),
      stockNumber,
      imageUrl: extractImageUrl(product.image_url),
      availableDate: product.yard_in_date?.trim() || null,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? 40.7535,
      lng: yard.lng ?? -111.94,
      section: null,
      row: product.vehicle_row?.trim() || null,
      space: null,
      detailsUrl: null,
      partsUrl: PRICES_URL,
      pricesUrl: PRICES_URL,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
