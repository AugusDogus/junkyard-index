import {
  Schema,
  VehicleResult,
  documentedOverride,
  inventoryVin,
  normalizeCanonicalMake,
  type ContactObservation,
  type PageRequest,
  type RawRowObservation,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";
import {
  assertCompleteWpHtml,
  buildWpYard,
  wpHasClass,
  wpHtmlAttribute,
  type WpYardConfig,
} from "../platforms/wp-html.ts";
import {
  normalizeYardSmartKnownColor,
  parseYardSmartSetDate,
  validateYardSmartPhotoUrl,
} from "../platforms/wp-yardsmart.ts";

const ORIGIN = "https://upullandsave.com";
const PAGE_SIZE = 100;
const MAX_YARD_RECORDS = 10_000;

type RtpYardCode = "595" | "1189" | "232" | "265" | "298";

const yard = (
  config: Omit<WpYardConfig, "source" | "email"> & { readonly code: RtpYardCode },
): YardDefinition => ({
  ...buildWpYard({ ...config, source: "rtp", email: null }),
  mapUrl: `${config.lat},${config.lng}`,
});

/** Fixed here. The site's own details are compared with these and never replace them. */
const YARDS: Readonly<Record<RtpYardCode, YardDefinition>> = {
  "595": yard({
    code: "595",
    name: "RTP Pick-A-Part - Lexington, KY",
    operator: "RTP Pick-A-Part",
    address: "351 E 7th St.",
    city: "Lexington",
    state: "KY",
    postalCode: "40508",
    lat: 38.05179,
    lng: -84.47859,
    websiteUrl: `${ORIGIN}/lexington-ky/rtp-pick-a-part/`,
    phone: "(859) 586-3505",
    initialMinimumCount: 124,
  }),
  "1189": yard({
    code: "1189",
    name: "RTP Pick-A-Part - Maiden, NC",
    operator: "RTP Pick-A-Part",
    address: "3978 NC-16",
    city: "Maiden",
    state: "NC",
    postalCode: "28650",
    lat: 35.611256,
    lng: -81.1192475,
    websiteUrl: `${ORIGIN}/maiden-nc/rtp-pick-a-part/`,
    phone: "(828) 673-8433",
    initialMinimumCount: 267,
  }),
  "232": yard({
    code: "232",
    name: "RTP Pick-A-Part - Hebron, KY",
    operator: "RTP Pick-A-Part",
    address: "2412 Petersburg Rd.",
    city: "Hebron",
    state: "KY",
    postalCode: "41048",
    lat: 39.06823,
    lng: -84.72011,
    websiteUrl: `${ORIGIN}/hebron-ky/rtp-pick-a-part/`,
    phone: "(859) 586-6877",
    initialMinimumCount: 372,
  }),
  "265": yard({
    code: "265",
    name: "RTP Pick-A-Part - Louisville, KY",
    operator: "RTP Pick-A-Part",
    address: "4700 Strawberry Ln.",
    city: "Louisville",
    state: "KY",
    postalCode: "40209",
    lat: 38.17967,
    lng: -85.75486,
    websiteUrl: `${ORIGIN}/louisville-ky/rtp-pick-a-part/`,
    phone: "(502) 912-8399",
    initialMinimumCount: 89,
  }),
  "298": yard({
    code: "298",
    name: "Raceway Pik-A-Part - Savannah, TN",
    operator: "Raceway Pik-A-Part",
    address: "410 County Home Rd.",
    city: "Savannah",
    state: "TN",
    postalCode: "38372",
    lat: 35.205261,
    lng: -88.197906,
    websiteUrl: `${ORIGIN}/savannah-tn/raceway-pik-a-part/`,
    phone: "(731) 727-8178",
    initialMinimumCount: 148,
  }),
};

const YARD_CODES: readonly RtpYardCode[] = ["595", "1189", "232", "265", "298"];

const TextField = Schema.NonEmptyString;

/** Optional, so a detail the site drops is reported instead of stopping the yard. */
const ContactText = Schema.optionalKey(Schema.NullOr(Schema.String));

const LocationSchema = Schema.Struct({
  options: Schema.Struct({ active: Schema.Boolean }),
  address: Schema.Struct({
    street_address: ContactText,
    city: ContactText,
    state: TextField,
    zip: ContactText,
    latitude: ContactText,
    longitude: ContactText,
  }),
  contact: Schema.optionalKey(Schema.Struct({ phone: ContactText, email: ContactText })),
  links: Schema.Struct({
    home: TextField,
    inventory: TextField,
  }),
  integrations: Schema.Struct({
    yardsmart: Schema.Struct({
      use_yardsmart: Schema.Boolean,
      yard_id: TextField,
    }),
  }),
});

const ThemeOptionsSchema = Schema.Struct({
  locations: Schema.Array(Schema.Json),
});

const RtpRawImageSchema = Schema.Struct({
  full: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
});

const RtpRawRecordSchema = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u)),
  yard_id: Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u)),
  stock_number: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
  year: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
  make: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
  model: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
  color: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
  vin: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
  yard_row: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
  date_set: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String))),
  active: Schema.Literals(["0", "1"]),
  status: Schema.NonEmptyString,
  images: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.Array(Schema.Json)))),
});

const AjaxPageSchema = Schema.Struct({
  draw: Schema.String,
  recordsTotal: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_YARD_RECORDS })),
  recordsFiltered: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_YARD_RECORDS })),
  data: Schema.Array(RtpRawRecordSchema),
});

const LocationIdentitySchema = Schema.Struct({
  integrations: Schema.Struct({
    yardsmart: Schema.Struct({
      yard_id: Schema.String,
    }),
  }),
});

const isLocationIdentity = Schema.is(LocationIdentitySchema);
const isRtpRawImage = Schema.is(RtpRawImageSchema);
const decodeThemeOptions = Schema.decodeUnknownSync(Schema.fromJsonString(ThemeOptionsSchema));
const decodeLocation = Schema.decodeUnknownSync(LocationSchema);
const decodeAjaxPage = Schema.decodeUnknownSync(Schema.fromJsonString(AjaxPageSchema));

const decodeStringArray = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

type RtpState = {
  readonly noncesByYard: Readonly<Record<string, string>>;
  readonly totalByYard: Readonly<Record<string, number>>;
  readonly lastStockByYard: Readonly<Record<string, string>>;
};

export interface RtpRow {
  readonly id: string;
  readonly yardCode: RtpYardCode;
  readonly stockNumber: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly color: string | null;
  readonly vin: string;
  readonly yardRow: string | null;
  readonly dateSet: string | null;
  readonly active: "0" | "1";
  readonly status: string;
  readonly imageUrl: string | null;
}

function optionalStr(v: string | null | undefined): string | null {
  return v !== null && v !== undefined && v.length <= 200 ? v : null;
}

function isRtpYardCode(code: string | undefined): code is RtpYardCode {
  return code === "595" || code === "1189" || code === "232" || code === "265" || code === "298";
}

interface RtpYardContext {
  readonly contact: ContactObservation;
  readonly nonce: string;
}

function parseYardContext(raw: string, yardCode: RtpYardCode): RtpYardContext {
  assertCompleteWpHtml(raw, `RTP yard ${yardCode} inventory`, { allowTrailingComments: true });
  const expected = YARDS[yardCode];
  const home = expected.websiteUrl ?? "";
  const assignments = [...raw.matchAll(/\$rtp\.o\.theme_options\s*=\s*(\{[\s\S]*?\});/gu)];
  const encoded = assignments[0]?.[1];

  if (assignments.length !== 1 || encoded === undefined) {
    throw new Error(`RTP yard ${yardCode} theme_options missing or ambiguous.`);
  }

  const directory = decodeThemeOptions(encoded);
  const matching: (typeof LocationSchema.Type)[] = [];

  for (const item of directory.locations) {
    if (isLocationIdentity(item) && item.integrations.yardsmart.yard_id === yardCode) {
      matching.push(decodeLocation(item));
    }
  }

  const loc = matching[0];

  if (
    matching.length !== 1 ||
    loc === undefined ||
    !loc.options.active ||
    !loc.integrations.yardsmart.use_yardsmart ||
    loc.address.state !== expected.state ||
    loc.links.home !== home ||
    loc.links.inventory !== `${home}inventory/`
  ) {
    throw new Error(`RTP yard ${yardCode} is missing, inactive, or changed identity.`);
  }

  const hiddenYards = [...raw.matchAll(/<input\b[^>]*>/giu)].flatMap(([tag]) =>
    wpHasClass(tag, "search-form-yard-id") ? [wpHtmlAttribute(tag, "value")] : [],
  );

  if (hiddenYards.length === 0 || hiddenYards.some((id) => id !== yardCode)) {
    throw new Error(`RTP yard ${yardCode} inventory form disagrees with YardSmart ID.`);
  }

  const ajax = /\$rtp\.o\.ajax\s*=\s*\{([\s\S]*?)\};/u.exec(raw)?.[1] ?? "";
  const ajaxUrl = /\burl:\s*'([^']+)'/u.exec(ajax)?.[1];
  const nonce = /\bnonce:\s*'([A-Za-z0-9]{1,64})'/u.exec(ajax)?.[1];
  const actionsRaw = /\bactions:\s*(\[[^\]]*\])/u.exec(ajax)?.[1];

  if (
    ajaxUrl !== `${ORIGIN}/wp-admin/admin-ajax.php` ||
    nonce === undefined ||
    actionsRaw === undefined ||
    !decodeStringArray(actionsRaw).includes("inventory")
  ) {
    throw new Error(`RTP yard ${yardCode} AJAX configuration missing or changed.`);
  }

  const { address, contact } = loc;

  return {
    contact: {
      kind: "values",
      yardCode,
      values: {
        address: address.street_address ?? null,
        city: address.city ?? null,
        postalCode: address.zip ?? null,
        phone: contact?.phone ?? null,
        email: contact?.email ?? null,
        mapUrl: `${address.latitude ?? ""},${address.longitude ?? ""}`,
      },
    },
    nonce,
  };
}

function ajaxPageRequest(yardCode: RtpYardCode, offset: number, nonce: string): PageRequest {
  const draw = offset / PAGE_SIZE + 1;

  const body = new URLSearchParams({
    action: "inventory",
    api_call: "getInventoryDatatablesArray",
    _ajax_nonce: nonce,
    draw: String(draw),
    start: String(offset),
    length: String(PAGE_SIZE),
    "params[yard_id]": yardCode,
    "params[year]": "false",
    "params[make]": "false",
    "params[model]": "false",
    "params[log]": "false",
    "search[value]": "",
    "search[regex]": "false",
    "order[0][column]": "5",
    "order[0][dir]": "asc",
    "columns[5][data]": "stock_number",
  }).toString();

  return {
    key: `rtp:${yardCode}:offset:${offset}`,
    kind: "listing",
    url: `${ORIGIN}/wp-admin/admin-ajax.php`,
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body,
    expectedMime: "application/json",
    allowedContentTypes: ["text/html"],
    followRedirects: false,
    yardCode,
  };
}

function encodeFilterSegment(value: string): string {
  return encodeURIComponent(
    value.replace(/\//gu, "_F_").replace(/\?/gu, "_Q_").replace(/#/gu, "_H_").replace(/%/gu, "_P_"),
  );
}

export const RTP_SOURCE: SourceDefinition<RtpRow, RtpState> = {
  source: "rtp",
  yards: { kind: "static", yards: YARD_CODES.map((code) => YARDS[code]) },
  site: {
    baseUrl: ORIGIN,
    platform: "wp-yardsmart",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      notReadMaxRatio: documentedOverride(0.1, "Preserve legacy 10% maximum rejection ratio."),
    },
  },
  start: () => ({
    pages: YARD_CODES.map((code) => ({
      key: `rtp:${code}:context`,
      kind: "directory",
      url: `${YARDS[code].websiteUrl ?? ""}inventory/`,
      expectedMime: "text/html",
      followRedirects: false,
      yardCode: code,
    })),
    initialState: { noncesByYard: {}, totalByYard: {}, lastStockByYard: {} },
  }),
  read(page, body, ctx) {
    if (!isRtpYardCode(page.yardCode)) {
      throw new Error(`RTP page ${page.key} missing valid yardCode.`);
    }

    const yardCode = page.yardCode;

    if (page.kind === "directory") {
      const { contact, nonce } = parseYardContext(body.body, yardCode);

      return {
        contacts: [contact],
        next: [ajaxPageRequest(yardCode, 0, nonce)],
        state: {
          ...ctx.state,
          noncesByYard: { ...ctx.state.noncesByYard, [yardCode]: nonce },
        },
      };
    }

    const offset = Number(page.key.split(":").at(-1) ?? "0");
    const draw = offset / PAGE_SIZE + 1;
    const parsed = decodeAjaxPage(body.body);

    // Commit 5764046c2: when YardSmart cache temporarily returns 0 rows on offset 0,
    // treat as transient-empty so prior yard inventory is preserved without crashing other yards.
    if (
      offset === 0 &&
      parsed.draw === String(draw) &&
      parsed.recordsTotal === 0 &&
      parsed.recordsFiltered === 0 &&
      parsed.data.length === 0
    ) {
      return {
        empty: {
          kind: "transient-empty",
          reason: `RTP yard ${yardCode} returned temporarily empty YardSmart sync (recordsTotal=0); preserving prior inventory.`,
        },
      };
    }

    const expected = Math.min(PAGE_SIZE, parsed.recordsTotal - offset);

    if (
      parsed.draw !== String(draw) ||
      parsed.recordsFiltered !== parsed.recordsTotal ||
      parsed.recordsTotal <= 0 ||
      expected <= 0 ||
      parsed.data.length !== expected
    ) {
      throw new Error(
        `RTP yard ${yardCode} offset ${offset} has contradictory totals, draw, or length.`,
      );
    }

    const prevTotal = ctx.state.totalByYard[yardCode];

    if (prevTotal !== undefined && prevTotal !== parsed.recordsTotal) {
      throw new Error(
        `RTP yard ${yardCode} total changed mid-crawl from ${prevTotal} to ${parsed.recordsTotal}.`,
      );
    }

    let lastStock = ctx.state.lastStockByYard[yardCode] ?? "";
    const seenIds = new Set<string>();
    const cars: RawRowObservation<RtpRow>[] = [];

    for (const raw of parsed.data) {
      if (raw.yard_id !== yardCode) {
        throw new Error(`RTP yard ${yardCode} record has mismatched yard_id ${raw.yard_id}.`);
      }

      if (seenIds.has(raw.id))
        throw new Error(`RTP yard ${yardCode} repeated record id ${raw.id}.`);
      seenIds.add(raw.id);

      const stockNumber =
        raw.stock_number !== null &&
        raw.stock_number !== undefined &&
        /^\d{12}$/u.test(raw.stock_number)
          ? raw.stock_number
          : null;

      if (stockNumber === null) {
        throw new Error(
          `RTP yard ${yardCode} offset ${offset} record ${raw.id} missing 12-digit stock_number ordering key.`,
        );
      }

      if (stockNumber <= lastStock) {
        throw new Error(
          `RTP yard ${yardCode} offset ${offset} repeated or reordered stock ${stockNumber}.`,
        );
      }

      lastStock = stockNumber;

      if (raw.active === "0") continue;

      let imageUrl: string | null = null;

      for (const img of (raw.images ?? []).slice(0, 100)) {
        if (isRtpRawImage(img) && img.full !== null && img.full !== undefined) {
          const valid = validateYardSmartPhotoUrl(img.full, ORIGIN, yardCode, raw.id);

          if (valid !== null) {
            imageUrl = valid;
            break;
          }
        }
      }

      const row: RtpRow = {
        id: raw.id,
        yardCode,
        stockNumber,
        year: optionalStr(raw.year) ?? "",
        make: optionalStr(raw.make) ?? "",
        model: optionalStr(raw.model) ?? "",
        color: optionalStr(raw.color),
        vin: optionalStr(raw.vin) ?? "",
        yardRow: optionalStr(raw.yard_row),
        dateSet: optionalStr(raw.date_set),
        active: raw.active,
        status: raw.status.trim(),
        imageUrl,
      };

      cars.push({
        yardCode,
        identityKey: row.vin || stockNumber,
        row,
      });
    }

    const nextOffset = offset + parsed.data.length;
    const nonce = ctx.state.noncesByYard[yardCode] ?? "";

    return {
      cars,
      empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
      next:
        nextOffset < parsed.recordsTotal
          ? [ajaxPageRequest(yardCode, nextOffset, nonce)]
          : undefined,
      state: {
        ...ctx.state,
        totalByYard: { ...ctx.state.totalByYard, [yardCode]: parsed.recordsTotal },
        lastStockByYard: { ...ctx.state.lastStockByYard, [yardCode]: lastStock },
      },
    };
  },
  toVehicle(row, yard) {
    const yearStr = row.year.trim();
    const vin = inventoryVin(row.vin, yearStr);
    const rawMake = row.make.trim();
    const make = normalizeCanonicalMake(rawMake);
    const model = row.model.trim();
    const yearNum = /^\d{4}$/u.test(yearStr) ? Number(yearStr) : null;

    if (
      vin === null ||
      yearNum === null ||
      yearNum < 1886 ||
      yearNum > 2100 ||
      make.length === 0 ||
      /^(?:other|unknown)$/iu.test(make) ||
      model.length === 0 ||
      /^(?:other|unknown)$/iu.test(model) ||
      row.active !== "1" ||
      row.status !== "set" ||
      yard.lat === null ||
      yard.lng === null
    ) {
      return VehicleResult.rejected(
        vin === null ? "Invalid or missing VIN." : "Invalid required YMM or status.",
        vin ?? undefined,
        {
          stockNumber: row.stockNumber,
          partialVin: row.vin || null,
          year: yearNum,
          make: make || null,
          model: model || null,
        },
      );
    }

    const yardRowTrimmed = row.yardRow?.trim() ?? "";

    return VehicleResult.accepted({
      source: "rtp",
      vin,
      year: yearNum,
      make,
      model,
      color: normalizeYardSmartKnownColor(row.color),
      stockNumber: row.stockNumber,
      imageUrl: row.imageUrl,
      availableDate: parseYardSmartSetDate(row.dateSet),
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat,
      lng: yard.lng,
      section: null,
      row: yardRowTrimmed.length > 0 ? yardRowTrimmed : null,
      space: null,
      detailsUrl: `${YARDS[row.yardCode].websiteUrl ?? ""}inventory/${yearStr}/${encodeFilterSegment(rawMake)}/${encodeFilterSegment(model)}/`,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
