import {
  Schema,
  VehicleResult,
  documentedOverride,
  inventoryVin,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  type JsonValue,
  type PageRequest,
  type SourceDefinition,
} from "../engine/public.ts";
import {
  assertCompleteWpHtml,
  buildWpYard,
  decodeWpEntities,
  validateWpPhotoUrl,
  wpBalancedElements,
  wpHasClass,
  wpHtmlAttribute,
} from "../platforms/wp-html.ts";
import {
  extractCanonicalLinks,
  extractDirectText,
  parseWooCatalogPage,
  type WooCardSummary,
} from "../platforms/woocommerce.ts";

const ORIGIN = "https://rohnersautoparts.com";
const CATALOG_URL = `${ORIGIN}/shop/?product-categories=vehicles`;
const PAGE_SIZE = 24;
const MAX_PAGES = 32;

const YARD = buildWpYard({
  source: "rohner",
  code: "willmar",
  name: "Rohner's Auto Parts, Inc.",
  operator: "Rohner's Auto Parts, Inc.",
  address: "1800 County Road 27 NW",
  city: "Willmar",
  state: "MN",
  postalCode: "56201",
  phone: "320-235-4602",
  email: "info@rohnersautoparts.com",
  lat: 45.2116768,
  lng: -95.06669989999999,
  websiteUrl: `${ORIGIN}/`,
  initialMinimumCount: 95,
});

function parseCatalogPageNumber(raw: string): number | null {
  const url = URL.parse(raw);

  if (
    url === null ||
    url.href !== raw ||
    url.origin !== ORIGIN ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.hash.length > 0 ||
    url.search !== "?product-categories=vehicles"
  ) {
    return null;
  }

  if (url.pathname === "/shop/") return 1;
  const match = /^\/shop\/page\/([1-9]\d*)\/$/u.exec(url.pathname);
  const page = Number(match?.[1]);

  return match !== null && page >= 2 && page <= MAX_PAGES ? page : null;
}

function isArticleUrl(raw: string): boolean {
  const url = URL.parse(raw);

  return (
    url !== null &&
    url.href === raw &&
    url.origin === ORIGIN &&
    url.username.length === 0 &&
    url.password.length === 0 &&
    url.search.length === 0 &&
    url.hash.length === 0 &&
    /^\/shop\/[a-z0-9_-]+\/$/iu.test(url.pathname)
  );
}

const clean = (value: string) => value.trim().replace(/\s+/gu, " ");
const comparable = (value: string) => clean(value).toLowerCase();
const distinct = (values: readonly string[]) => [...new Set(values.map(clean))];

const usable = (value: string): boolean =>
  /[a-z0-9]/iu.test(value) &&
  !/^(?:0+|other|unknown|not\s*available|n[\s/.-]*a[\s.]*|none|null|undefined|[-?]+)$/iu.test(
    value.trim(),
  );

const singleOptional = (values: readonly string[]): string | null => {
  const valid = distinct(values.filter((v) => usable(clean(v))));

  return valid.length === 1 ? (valid[0] ?? null) : null;
};

const destinationBase = (value: string): string => {
  const url = URL.parse(value);

  if (url === null) return value;
  url.hash = "";

  return url.href;
};

const isComponentImage = (value: string): boolean =>
  /\b(?:fits|fitment|headlight|taillight)\b/iu.test(value);

const validatePhoto = (value: string | undefined): string | null =>
  validateWpPhotoUrl(
    value,
    ["rohnersautoparts.com"],
    /^\/wp-content\/uploads\/.*\.(?:jpe?g|png|webp)$/iu,
    { rejectPlaceholders: true },
  );

const rDecode = (raw: string) => decodeWpEntities(raw, { nbspChar: "\u00a0" });
const rText = (raw: string) => rDecode(raw.replace(/<[^>]*>/gu, " ")).trim();

type RohnerState = {
  readonly expectedTotal: number | null;
  readonly cardsByUrl: Readonly<Record<string, WooCardSummary>>;
};

export interface RohnerDetailRow {
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly stockNumber: string | null;
  readonly imageUrl: string | null;
  readonly color: string | null;
  readonly trim: string | null;
  readonly engine: string | null;
  readonly transmission: string | null;
  readonly detailsUrl: string;
}

const isJsonString = Schema.is(Schema.String);
const isJsonNumber = Schema.is(Schema.Number);
const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json));
const decodeJsonValue = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

function parseDetailAndAssess(raw: string, requestUrl: string, card: WooCardSummary) {
  const html = assertCompleteWpHtml(raw, `Rohner detail ${requestUrl}`);

  const namedClaims: { readonly boundary: string; readonly value: string }[] = [
    ...card.titles.map((value) => ({ boundary: `${card.id}:title`, value })),
    ...card.imageClaims,
  ];

  const destinationClaims = [...extractCanonicalLinks(html, "\u00a0")];
  const fields: { readonly label: string; readonly value: string }[] = [];
  const skuValues: string[] = [];
  const categories: { readonly text: string; readonly href: string }[] = [];
  const galleryImages: Readonly<Record<string, string>>[] = [];
  let structuredParseErrors = 0;

  for (const title of wpBalancedElements(html, "title")) {
    namedClaims.push({ boundary: "document-title", value: rText(title.body) });
  }

  for (const [tag] of html.matchAll(/<meta\b[^>]*>/giu)) {
    const prop = wpHtmlAttribute(tag, "property") ?? wpHtmlAttribute(tag, "name");

    if (prop === "og:title" || prop === "twitter:title") {
      namedClaims.push({ boundary: prop, value: rDecode(wpHtmlAttribute(tag, "content") ?? "") });
    }
  }

  const summaries = wpBalancedElements(
    html,
    "div",
    (tag) => wpHasClass(tag, "summary") && wpHasClass(tag, "entry-summary"),
    { disallowNestedMatch: true },
  );

  for (const [index, summary] of summaries.entries()) {
    for (const desc of wpBalancedElements(summary.body, "div", (tag) =>
      wpHasClass(tag, "woocommerce-product-details__short-description"),
    )) {
      const lines = rDecode(
        desc.body.replace(/<br\s*\/?>/giu, "\n").replace(/<[^>]*>/gu, ""),
      ).split(/\r?\n/u);

      for (const rawLine of lines) {
        const line = rawLine.trim();

        if (line.length === 0) continue;
        const colon = line.indexOf(":");

        if (colon >= 0) {
          fields.push({
            label: line.slice(0, colon).trim(),
            value: line.slice(colon + 1).trim(),
          });
        }
      }
    }

    for (const h1 of wpBalancedElements(summary.body, "h1", (tag) =>
      wpHasClass(tag, "product_title"),
    )) {
      namedClaims.push({ boundary: `summary-${index}-h1`, value: rText(h1.body) });
    }

    for (const nav of wpBalancedElements(summary.body, "nav", (tag) =>
      wpHasClass(tag, "woocommerce-breadcrumb"),
    )) {
      const leaf = extractDirectText(nav.body, "\u00a0")
        .replace(/^[\s/]+/u, "")
        .trim();

      if (leaf.length > 0) {
        namedClaims.push({ boundary: `summary-${index}-breadcrumb-leaf`, value: leaf });
      }
    }

    for (const sku of wpBalancedElements(summary.body, "span", (tag) => wpHasClass(tag, "sku"))) {
      skuValues.push(rText(sku.body));
    }

    for (const catSpan of wpBalancedElements(
      summary.body,
      "span",
      (tag) => wpHasClass(tag, "single-product-category") || wpHasClass(tag, "posted_in"),
    )) {
      for (const anchor of wpBalancedElements(catSpan.body, "a")) {
        categories.push({
          text: rText(anchor.body),
          href: rDecode(wpHtmlAttribute(anchor.tag, "href") ?? ""),
        });
      }
    }
  }

  for (const gallery of wpBalancedElements(html, "div", (tag) =>
    wpHasClass(tag, "woocommerce-product-gallery"),
  )) {
    for (const [imgTag] of gallery.body.matchAll(/<img\b[^>]*>/giu)) {
      const attrs: Record<string, string> = {};

      for (const key of ["alt", "title", "src", "data-src"] as const) {
        const val = wpHtmlAttribute(imgTag, key);

        if (val !== null) attrs[key] = rDecode(val);
      }

      galleryImages.push(attrs);
    }

    for (const [tag] of (gallery.tag + gallery.body).matchAll(/<[a-z][\w:-]*\b[^>]*>/giu)) {
      for (const key of ["alt", "title", "data-thumb-alt", "data-caption", "aria-label"] as const) {
        const val = wpHtmlAttribute(tag, key);

        if (val !== null && val.length > 0) {
          namedClaims.push({ boundary: `gallery-image-${key}`, value: rDecode(val) });
        }
      }
    }
  }

  const pushStructuredField = (label: string, value: JsonValue | undefined) => {
    if (isJsonString(value) || isJsonNumber(value)) {
      fields.push({ label, value: rDecode(String(value)) });
    }
  };

  const walkStructured = (value: JsonValue | undefined, donorContext = false): void => {
    if (Array.isArray(value)) {
      for (const item of value) walkStructured(item, donorContext);

      return;
    }

    if (!isJsonObject(value)) return;
    const rawType = value["@type"];

    const types: string[] = isJsonString(rawType)
      ? [rawType]
      : Array.isArray(rawType)
        ? rawType.filter(isJsonString)
        : [];

    const inDonor =
      donorContext ||
      types.some((t) => ["WebPage", "Product", "ProductGroup", "Vehicle", "Car"].includes(t));

    for (const key of ["name", "caption"] as const) {
      const v = value[key];

      if (isJsonString(v)) {
        namedClaims.push({ boundary: `structured-${types.join("/")}.${key}`, value: rDecode(v) });
      }
    }

    if (types.includes("WebPage")) {
      for (const key of ["@id", "url"] as const) {
        const v = value[key];

        if (isJsonString(v)) {
          destinationClaims.push({
            boundary: "og:url",
            value: key === "@id" ? destinationBase(v) : v,
          });
        }
      }
    }

    if (types.some((t) => ["Product", "ProductGroup", "Vehicle", "Car"].includes(t))) {
      for (const key of ["url", "@id"] as const) {
        const v = value[key];

        if (isJsonString(v)) {
          destinationClaims.push({
            boundary: "og:url",
            value: key === "@id" ? destinationBase(v) : v,
          });
        }
      }

      for (const key of ["vehicleIdentificationNumber", "vin"] as const) {
        pushStructuredField("VIN", value[key]);
      }
    }

    if (
      inDonor &&
      types.includes("PropertyValue") &&
      isJsonString(value.name) &&
      /^(?:year|make|model|vin)$/iu.test(value.name)
    ) {
      pushStructuredField(value.name, value.value);
    }

    if (inDonor && types.some((t) => ["ReadAction", "BuyAction"].includes(t))) {
      const rawTarget = value.target;

      const targets: readonly (JsonValue | undefined)[] = Array.isArray(rawTarget)
        ? rawTarget
        : [rawTarget];

      for (const target of targets) {
        const text = isJsonString(target)
          ? target
          : isJsonObject(target) && isJsonString(target.urlTemplate)
            ? target.urlTemplate
            : null;

        if (text !== null) destinationClaims.push({ boundary: "og:url", value: text });
      }
    }

    if (types.some((t) => ["Vehicle", "Car"].includes(t))) {
      pushStructuredField("Year", value.modelDate);
      pushStructuredField("Year", value.vehicleModelDate);
      pushStructuredField("Model", value.model);

      for (const key of ["brand", "manufacturer"] as const) {
        const b = value[key];
        pushStructuredField("Make", isJsonObject(b) ? b.name : b);
      }
    }

    for (const child of Object.values(value)) walkStructured(child, inDonor);
  };

  for (const match of raw.matchAll(/(<script\b[^>]*>)([\s\S]*?)<\/script\s*>/giu)) {
    if (wpHtmlAttribute(match[1] ?? "", "type") !== "application/ld+json") continue;

    try {
      walkStructured(decodeJsonValue(match[2] ?? ""));
    } catch {
      structuredParseErrors += 1;
    }
  }

  const values = (label: string) =>
    fields.flatMap((f) => (f.label.toLowerCase() === label.toLowerCase() ? [f.value] : []));

  const yearValues = distinct(values("Year"));
  const vinValues = distinct(values("VIN"));

  const validVinClaims = [
    ...new Set(
      vinValues.flatMap((v) =>
        (yearValues.length > 0 ? yearValues : [""]).flatMap((y) => {
          const parsed = inventoryVin(v, y);

          return parsed === null ? [] : [parsed];
        }),
      ),
    ),
  ];

  if (summaries.length !== 1 || structuredParseErrors > 0) {
    throw new Error(
      `Rohner detail ${requestUrl} missing WooCommerce product summary or has invalid JSON-LD (summaries=${summaries.length}, jsonLdErrors=${structuredParseErrors}).`,
    );
  }

  const titleStocks = namedClaims.flatMap((c) =>
    [...c.value.matchAll(/\(([a-z0-9-]+)\)/giu)].map((m) => m[1] ?? ""),
  );

  const stockRaw = singleOptional([...skuValues, ...titleStocks]);

  const stockNumber =
    stockRaw !== null &&
    stockRaw.length <= 100 &&
    !/[/?#]/u.test(stockRaw) &&
    ![...stockRaw].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
      ? stockRaw
      : null;

  const conflicts: string[] = [];
  const required: Record<string, string> = {};

  for (const label of ["Year", "Make", "Model", "VIN"] as const) {
    const claims = distinct(values(label));

    const norm = [
      ...new Set(claims.map((v) => (label === "VIN" ? v.toUpperCase() : comparable(v)))),
    ];

    if (norm.length > 1) conflicts.push(`Conflicting native ${label} claims.`);
    required[label] = claims[0] ?? "";
  }

  const yearStr = required.Year ?? "";
  const makeRaw = required.Make ?? "";
  const modelRaw = required.Model ?? "";
  const vin = inventoryVin(required.VIN ?? "", yearStr);
  const parsedYear = /^\d{4}$/u.test(yearStr) ? Number(yearStr) : null;

  const requiredMissing =
    parsedYear === null ||
    parsedYear < 1886 ||
    parsedYear > 2100 ||
    !usable(makeRaw) ||
    !usable(modelRaw) ||
    vin === null;

  for (const claim of destinationClaims) {
    if (claim.value !== requestUrl) conflicts.push("Conflicting native destination.");
  }

  if (!requiredMissing) {
    const prefix = comparable(`${yearStr} ${makeRaw} ${modelRaw}`);

    for (const claim of namedClaims) {
      const text = comparable(claim.value);

      if (
        /^\d{4}\b/u.test(text) &&
        text !== prefix &&
        !text.startsWith(`${prefix} `) &&
        !text.startsWith(`${prefix}(`)
      ) {
        conflicts.push(`Unreconciled YMM claim at ${claim.boundary}.`);
      }
    }
  }

  const rejectContext = {
    stockNumber,
    partialVin: required.VIN || null,
    year: parsedYear,
    make: usable(makeRaw) ? normalizeCanonicalMake(makeRaw) : null,
    model: usable(modelRaw) ? modelRaw : null,
  };

  if (conflicts.length > 0 || requiredMissing || vin === null) {
    return {
      kind: "rejected" as const,
      reason: conflicts.length > 0 ? distinct(conflicts).join(" ") : "Missing or invalid VIN/YMM.",
      validVinClaims,
      context: rejectContext,
    };
  }

  const hasVehiclesCategory = categories.some(
    (c) => c.text === "Vehicles" && c.href === `${ORIGIN}/product-category/vehicles/`,
  );

  if (!hasVehiclesCategory) {
    return {
      kind: "rejected" as const,
      reason: "Native Vehicles category membership missing.",
      validVinClaims,
      context: rejectContext,
    };
  }

  const isSoldRebuilder = namedClaims.some(
    (claim) =>
      /\bsold[- ]rebuilder\b/iu.test(claim.value) &&
      /^(?:document-title|og:title|summary-\d+-(?:h1|breadcrumb-leaf)|.*:title)$/u.test(
        claim.boundary,
      ),
  );

  if (isSoldRebuilder) {
    return { kind: "excluded" as const };
  }

  const photo =
    galleryImages
      .filter((img) => !isComponentImage(`${img.alt ?? ""} ${img.title ?? ""}`))
      .flatMap((img) => [validatePhoto(img["data-src"]), validatePhoto(img.src)])
      .find((u) => u !== null) ?? null;

  return {
    kind: "accepted" as const,
    row: {
      vin,
      year: Number(yearStr),
      make: normalizeCanonicalMake(makeRaw),
      model: modelRaw,
      stockNumber,
      imageUrl: photo,
      color: normalizeCanonicalColor(singleOptional(values("Color"))),
      trim: singleOptional(values("Submodel")),
      engine: singleOptional(values("Engine")),
      transmission: singleOptional(values("Transmission")),
      detailsUrl: requestUrl,
    } satisfies RohnerDetailRow,
  };
}

export const ROHNER_SOURCE: SourceDefinition<RohnerDetailRow, RohnerState> = {
  source: "rohner",
  realVinConflictPolicy: "quarantine-on-identity-mismatch",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "woocommerce",
    transport: "http",
    limits: {
      spacingMs: documentedOverride(1_600, "Rohner legacy 1.6s serial request gap."),
      notReadMaxRatio: documentedOverride(0.1, "Preserve legacy 10% maximum rejection ratio."),
    },
  },
  start: () => ({
    pages: [
      {
        key: "rohner:catalog:1",
        kind: "directory",
        url: CATALOG_URL,
        expectedMime: "text/html",
        followRedirects: false,
        yardCode: YARD.code,
      },
    ],
    initialState: { expectedTotal: null, cardsByUrl: {} },
  }),
  read(page, body, ctx) {
    if (page.kind === "directory") {
      const pageNum = parseCatalogPageNumber(page.url);

      if (pageNum === null) {
        throw new Error(`Rohner catalog URL outside Vehicles directory: ${page.url}`);
      }

      const html = assertCompleteWpHtml(body.body, `Rohner catalog page ${pageNum}`);

      const parsed = parseWooCatalogPage(html, {
        label: "Rohner",
        page: pageNum,
        pageSize: PAGE_SIZE,
        maxPages: MAX_PAGES,
        requiredCardClass: "product_cat-vehicles",
        parseCatalogPage: parseCatalogPageNumber,
        isProductUrl: isArticleUrl,
      });

      if (ctx.state.expectedTotal !== null && parsed.total !== ctx.state.expectedTotal) {
        throw new Error(
          `Rohner catalog total changed mid-crawl from ${ctx.state.expectedTotal} to ${parsed.total}.`,
        );
      }

      const cardsByUrl = Object.fromEntries(Object.entries(ctx.state.cardsByUrl));

      for (const post of parsed.posts) {
        if (cardsByUrl[post.url] !== undefined) {
          throw new Error(`Rohner catalog page ${pageNum} repeated product URL ${post.url}.`);
        }

        cardsByUrl[post.url] = post;
      }

      const next: PageRequest[] = [];

      if (parsed.nextUrl !== null) {
        next.push({
          key: `rohner:catalog:${pageNum + 1}`,
          kind: "directory",
          url: parsed.nextUrl,
          expectedMime: "text/html",
          followRedirects: false,
          yardCode: YARD.code,
        });
      } else {
        const collectedUrls = Object.keys(cardsByUrl);

        if (collectedUrls.length !== parsed.total) {
          throw new Error(
            `Rohner catalog collected ${collectedUrls.length} unique product URLs; expected ${parsed.total}.`,
          );
        }

        for (const url of collectedUrls) {
          next.push({
            key: `rohner:detail:${url}`,
            kind: "detail",
            url,
            expectedMime: "text/html",
            followRedirects: false,
            yardCode: YARD.code,
          });
        }
      }

      return {
        next,
        state: { expectedTotal: parsed.total, cardsByUrl },
      };
    }

    const card = ctx.state.cardsByUrl[page.url];

    if (card === undefined) {
      throw new Error(`Rohner detail ${page.url} missing catalog card summary.`);
    }

    const assessed = parseDetailAndAssess(body.body, page.url, card);

    if (assessed.kind === "excluded") {
      return { empty: { kind: "confirmed-empty" } };
    }

    if (assessed.kind === "rejected") {
      const vinForReject = assessed.validVinClaims[0] ?? null;
      const extraVins = assessed.validVinClaims.filter((v) => v !== vinForReject);

      return {
        empty: { kind: "confirmed-empty" },
        rejected: [
          {
            yardCode: YARD.code,
            vin: vinForReject,
            reason: assessed.reason,
            context: {
              ...assessed.context,
              detailsUrl: page.url,
              extraVins: extraVins.length > 0 ? extraVins : undefined,
            },
          },
        ],
      };
    }

    return {
      cars: [
        {
          yardCode: YARD.code,
          identityKey: assessed.row.vin,
          row: assessed.row,
        },
      ],
    };
  },
  toVehicle(row, yard) {
    return VehicleResult.accepted({
      source: "rohner",
      vin: row.vin,
      year: row.year,
      make: row.make,
      model: row.model,
      color: row.color,
      stockNumber: row.stockNumber,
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
      detailsUrl: row.detailsUrl,
      partsUrl: null,
      pricesUrl: null,
      engine: row.engine,
      trim: row.trim,
      transmission: row.transmission,
    });
  },
};
