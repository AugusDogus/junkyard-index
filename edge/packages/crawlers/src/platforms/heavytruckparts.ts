import {
  Region,
  VehicleResult,
  YardService,
  documentedOverride,
  inventoryVin,
  inventoryVinWithCheckDigit,
  normalizeCanonicalMake,
  type CensusVehicle,
  type IngestionSource,
  type PageRequest,
  type RawRowObservation,
  type ReadOutcome,
  type RejectedRowObservation,
  type SourceDefinition,
  type YardDefinition,
  pageContacts,
  type ContactField,
} from "../engine/public.ts";

export const HTP_ORIGIN = "https://www.heavytruckparts.net";
export const HTP_PAGE_SIZE = 25;
export const HTP_MAX_PAGE = 80;
export const HTP_YEAR_FLOOR = 1000;
export const HTP_YEAR_CEILING = 9999;

const HTP_MAKE_SLUG_RE = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/u;
const HTP_DOCUMENT_LIMIT = 2 * 1024 * 1024;
const CHALLENGE_BYTE_CEILING = 16 * 1024;
const SEED_ITEMS = 20;
const HTP_DEFERRABLE_STATUSES: readonly number[] = [500, 502, 503, 504, 520, 521, 522, 523, 524];

const CLIENT_CHALLENGE_TITLE_RE = /<title\b[^>]*>\s*Client Challenge\s*<\/title\s*>/iu;
const CLIENT_CHALLENGE_JS_DISABLED_RE = /\bJavaScript is disabled in your browser\b/iu;

const CLIENT_CHALLENGE_INTERSTITIAL_RE =
  /\b(?:Please enable JavaScript|Client Challenge|challenge)\b/iu;

const MISSING_TEXT_RE = /^(?:|UNKNOWN|OTHER|NONE|NULL|N\/?A|-|0+)$/u;
const MARKETPLACE_PRICE_RE = /^(?:Please Call|\$[\d,]+\.\d{2})$/u;

const HTML_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["lt", "<"],
  ["gt", ">"],
]);

const utf8Encoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

export interface HtpStoreRef {
  readonly supplier: string;
  readonly store: string;
}

export type HtpSliceQuery = {
  readonly start: number;
  readonly end: number;
  readonly make: string | null;
};

export interface HtpParsedRecord {
  readonly id: string;
  readonly url: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly vin: string;
  readonly description: string;
  readonly price?: string | undefined;
  readonly imageUrl: string | null;
  readonly engine: string | null;
  readonly transmission: string | null;
}

export interface HtpSupplierConfig extends HtpStoreRef {
  readonly code: string;
  readonly label: string;
  readonly itemCategory: string;
  readonly title: string;
  readonly location: string;
  readonly attributes: "vin-only" | "vehicle-specs" | "marketplace";
  readonly maxStoreCount: number;
  /** Text that proves the store belongs to this business. */
  readonly storeClaims: readonly string[];
  /** Yard contact details the store page shows. */
  readonly contactFields?: readonly ContactField[] | undefined;
  readonly ownerGuard?:
    | {
        readonly url: string;
        readonly verify: (html: string) => string | null;
      }
    | undefined;
  readonly validateCard?: ((record: HtpParsedRecord) => string | null) | undefined;
  readonly excludeRecord?: ((record: HtpParsedRecord) => string | null) | undefined;
  readonly rejectRecord?:
    | ((record: HtpParsedRecord, canonicalVin: string | null) => string | null)
    | undefined;
  readonly requireVinCheckDigit: boolean;
  readonly maxYearMode: "fetched-plus-one" | "2100";
  readonly makeAliases?: ReadonlyMap<string, string> | undefined;
  readonly yard: {
    readonly name: string;
    readonly operator: string | null;
    readonly address: string;
    readonly city: string;
    readonly state: string;
    readonly postalCode: string;
    readonly phone: string | null;
    readonly email: string | null;
    readonly lat: number;
    readonly lng: number;
    readonly websiteUrl: string;
    readonly minimum: number;
  };
}

export interface HtpSourceConfig {
  readonly source: IngestionSource;
  readonly suppliers: readonly HtpSupplierConfig[];
}

export interface HtpEmittedRow {
  readonly record: HtpParsedRecord;
  readonly maxYear: number;
}

type HtpSliceNode = {
  readonly query: HtpSliceQuery;
  readonly count: number;
  readonly refined: boolean;
};

type HtpPendingStep =
  | { readonly kind: "partition"; readonly query: HtpSliceQuery }
  | { readonly kind: "probe"; readonly query: HtpSliceQuery }
  | {
      readonly kind: "check";
      readonly query: HtpSliceQuery;
      readonly count: number;
      readonly probed: boolean;
    };

type HtpSeenEntry = readonly [number | null, string | null, string];

type HtpActiveYardState = {
  readonly yardCode: string;
  readonly storeTotal: number;
  readonly phase: "listing" | "slices";
  readonly curPage: number;
  readonly curRows: number;
  readonly curLastLinks: readonly number[];
  readonly listingRows: number;
  readonly pending: readonly HtpPendingStep[];
  readonly currentStep: {
    readonly kind: "partition" | "probe";
    readonly query: HtpSliceQuery;
  } | null;
  readonly nodes: readonly HtpSliceNode[];
  readonly stepSeq: number;
  readonly seen: { readonly [id: string]: HtpSeenEntry };
  readonly vinStatus: { readonly [vin: string]: string };
};

export type HtpPlatformState = {
  readonly active: HtpActiveYardState | null;
};

export function htpKey(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toUpperCase();
}

export function htpMissing(value: string): boolean {
  return MISSING_TEXT_RE.test(htpKey(value));
}

export function htpStoreUrl(ref: HtpStoreRef): string {
  return `${HTP_ORIGIN}/search.php?fltpc=${ref.supplier}&store=${ref.store}`;
}

function pageSuffix(page: number): string {
  if (!Number.isSafeInteger(page) || page < 1 || page > HTP_MAX_PAGE) {
    throw new Error(`HTP page must be an integer from 1 through ${HTP_MAX_PAGE}.`);
  }

  return page > 1 ? `&page=${page}` : "";
}

export function htpListingUrl(ref: HtpStoreRef, page: number): string {
  return `${HTP_ORIGIN}/search/Any/Any/Complete-Vehicle?fltpc=${ref.supplier}&store=${ref.store}${pageSuffix(page)}`;
}

export function htpSliceUrl(ref: HtpStoreRef, query: HtpSliceQuery, page: number): string {
  const { start, end, make } = query;

  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < HTP_YEAR_FLOOR ||
    end > HTP_YEAR_CEILING ||
    start > end
  ) {
    throw new Error(
      `HTP year slice ${start}-${end} is outside ${HTP_YEAR_FLOOR}-${HTP_YEAR_CEILING}.`,
    );
  }

  if (make !== null && (start !== end || !HTP_MAKE_SLUG_RE.test(make) || make === "Any")) {
    throw new Error(
      `HTP make slice requires a single year and native make slug, got ${JSON.stringify(make)} for ${start}-${end}.`,
    );
  }

  return `${HTP_ORIGIN}/search/${make ?? "Any"}/Any/Complete-Vehicle?fltpc=${ref.supplier}&store=${ref.store}&year_start=${start}&year_end=${end}${pageSuffix(page)}`;
}

export function htpStoreTolerance(store: number): number {
  return Math.max(5, Math.ceil((store * 2) / 100));
}

export function isHtpChallengeHtml(raw: string): boolean {
  if (raw.length > CHALLENGE_BYTE_CEILING || utf8ByteLength(raw) > CHALLENGE_BYTE_CEILING) {
    return false;
  }

  if (CLIENT_CHALLENGE_TITLE_RE.test(raw)) return true;

  return CLIENT_CHALLENGE_JS_DISABLED_RE.test(raw) && CLIENT_CHALLENGE_INTERSTITIAL_RE.test(raw);
}

export function htpText(value: string): string {
  return value
    .replace(/<[^>]*>/gu, " ")
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, (entity: string, key: string) => {
      if (!key.startsWith("#")) return HTML_ENTITIES.get(key.toLowerCase()) ?? entity;
      const hex = /^#x/iu.test(key);
      const point = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);

      if (point <= 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) {
        throw new Error("HeavyTruckParts HTML contains an invalid character reference.");
      }

      return String.fromCodePoint(point);
    })
    .replace(/\s+/gu, " ")
    .trim();
}

export function htpHtmlAttribute(tag: string, name: string): string | null {
  const lower = name.toLowerCase();
  let found: string | null = null;
  let count = 0;

  for (const match of tag.matchAll(/([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu)) {
    if (match[1]?.toLowerCase() !== lower) continue;
    count += 1;
    found = match[2] ?? match[3] ?? match[4] ?? "";
  }

  if (count > 1) throw new Error(`Duplicate inventory HTML attribute ${name}.`);

  return count === 1 ? found : null;
}

function stripRawText(html: string): string {
  const clean = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");

  if (/<!--|<(?:script|style)\b/iu.test(clean)) {
    throw new Error("Unclosed inventory comment or raw-text element.");
  }

  return clean;
}

function diagnosticText(value: string): string {
  try {
    return htpText(value);
  } catch {
    return value
      .replace(/<[^>]*>/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
  }
}

export function htpHtmlDiagnostics(raw: string): string {
  const bytes = utf8ByteLength(raw);
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/iu.exec(raw);
  const title = titleMatch?.[1] ? diagnosticText(titleMatch[1]).slice(0, 120) : "none";
  const visible = raw.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, " ");
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/iu.exec(visible);
  const snippet = diagnosticText(bodyMatch?.[1] ?? visible).slice(0, 160);

  return `bytes=${bytes}, title=${JSON.stringify(title)}, snippet=${JSON.stringify(snippet)}`;
}

export function htpDocument(raw: string): string {
  if (isHtpChallengeHtml(raw)) {
    throw new Error(
      `Blocked by HTTP 200 Client Challenge interstitial (${htpHtmlDiagnostics(raw)}).`,
    );
  }

  const clean = stripRawText(raw);

  if (utf8ByteLength(raw) > HTP_DOCUMENT_LIMIT || !/<\/body>\s*<\/html>\s*$/iu.test(clean)) {
    throw new Error("HeavyTruckParts document is oversized or truncated.");
  }

  return clean;
}

export function htpDivs(raw: string, className: string): string[] {
  const results: string[] = [];

  for (const start of raw.matchAll(/<div\b[^>]*>/giu)) {
    const tag = start[0];
    const classes = htpHtmlAttribute(tag, "class")?.split(/\s+/u) ?? [];

    if (!classes.includes(className)) continue;

    const startIdx = start.index ?? 0;
    const tail = raw.slice(startIdx);
    let depth = 0;
    let found: string | null = null;

    for (const inner of tail.matchAll(/<\/?div\b[^>]*>/giu)) {
      depth += /^<\//u.test(inner[0]) ? -1 : 1;

      if (depth === 0) {
        found = tail.slice(0, (inner.index ?? 0) + inner[0].length);
        break;
      }
    }

    if (found === null) throw new Error("HeavyTruckParts inventory contains an incomplete div.");
    results.push(found);
  }

  return results;
}

export function htpAnchors(raw: string): { readonly href: string; readonly text: string }[] {
  const out: { readonly href: string; readonly text: string }[] = [];

  for (const match of raw.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/giu)) {
    out.push({
      href: htpText(htpHtmlAttribute(match[1] ?? "", "href") ?? ""),
      text: htpText(match[2] ?? ""),
    });
  }

  return out;
}

function buildItemMatchers(supplier: HtpSupplierConfig) {
  if (
    !/^\d+$/u.test(supplier.supplier) ||
    !/^[1-9]\d*$/u.test(supplier.store) ||
    !/^[A-Za-z0-9-]+$/u.test(supplier.itemCategory)
  ) {
    throw new Error(`HeavyTruckParts supplier configuration for ${supplier.code} is invalid.`);
  }

  const query =
    supplier.attributes === "marketplace" ? "(?:\\?oemnum=(?:\\*|[A-Za-z0-9%._-]+))?" : "";

  const itemRe = new RegExp(
    `^https://www\\.heavytruckparts\\.net/item/[A-Za-z0-9%()_-]+/[A-Za-z0-9%()_-]+/${supplier.itemCategory}/${supplier.supplier}/${supplier.store}/([1-9]\\d{0,9})${query}$`,
    "u",
  );

  const imageRe = new RegExp(
    `^https://webp\\.heavytruckparts\\.net/image/[A-Za-z0-9%()_-]+_${supplier.itemCategory}_${supplier.supplier}_${supplier.store}_([1-9]\\d{0,9})_1\\.webp$`,
    "iu",
  );

  const estimateRe = new RegExp(
    `^create_estimate\\(${supplier.supplier}, (\\d+), ${supplier.store}, 9000, '([^']*)', '([^']*)', 'empty'\\)$`,
    "u",
  );

  return {
    itemId: (raw: string): string | null => itemRe.exec(raw)?.[1] ?? null,
    boundImage: (raw: string, id: string): boolean => imageRe.exec(raw)?.[1] === id,
    estimateRe,
  };
}

export function parseHtpStorePage(
  raw: string,
  supplier: HtpSupplierConfig,
): { readonly ok: true; readonly total: number } | { readonly ok: false; readonly detail: string } {
  const html = htpDocument(raw);
  const text = htpText(html);
  const missingClaims = supplier.storeClaims.filter((claim) => !text.includes(claim));

  if (missingClaims.length > 0) {
    return {
      ok: false,
      detail: `${supplier.label} store identity changed (missing=${missingClaims.join("|")}, ${htpHtmlDiagnostics(html)}).`,
    };
  }

  const expectedHref = htpListingUrl(supplier, 1);
  const links = htpAnchors(html).filter((a) => a.href === expectedHref);
  const total = Number(/^Complete Vehicle - (\d+)$/u.exec(links[0]?.text ?? "")?.[1]);

  if (
    links.length !== 1 ||
    !Number.isSafeInteger(total) ||
    total < 1 ||
    total > supplier.maxStoreCount
  ) {
    throw new Error(`${supplier.label} store lacks a unique bounded Complete Vehicle count.`);
  }

  return { ok: true, total };
}

export function parseHtpCards(region: string, supplier: HtpSupplierConfig): HtpParsedRecord[] {
  const { itemId, boundImage, estimateRe } = buildItemMatchers(supplier);
  const cards = htpDivs(region, "product");
  const records: HtpParsedRecord[] = [];

  for (const card of cards) {
    const itemLinks = htpAnchors(card).filter((a) => a.href.includes("/item/"));
    const destinations = new Set<string>();

    for (const anchor of itemLinks) {
      const isRequestInfoPair =
        anchor.text === "Request Info" &&
        itemLinks.some(
          (other) => other.text !== "Request Info" && anchor.href === `${other.href}?inquiry=true`,
        );

      if (!isRequestInfoPair) destinations.add(anchor.href);
    }

    const path = [...destinations][0] ?? "";
    const url = `${HTP_ORIGIN}${path}`;
    const id = itemId(url);

    if (destinations.size !== 1 || !path.startsWith("/item/") || id === null) {
      throw new Error(
        "HeavyTruckParts card has a foreign owner/category or conflicting destination.",
      );
    }

    const headings = [...card.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/giu)];
    const title = htpText(headings[0]?.[1] ?? "");

    const year =
      (supplier.attributes === "marketplace" ? /^(\d+) /u : /^(\d{4}) /u).exec(title)?.[1] ?? "";

    const controls: string[] = [];

    for (const match of card.matchAll(/<button\b[^>]*>/giu)) {
      const call = htpHtmlAttribute(match[0], "onclick");

      if (call?.startsWith("create_estimate(")) controls.push(htpText(call));
    }

    const claim = estimateRe.exec(controls[0] ?? "");
    const make = claim?.[2]?.trim() ?? "";
    const model = claim?.[3]?.trim() ?? "";

    const expectedTitle =
      supplier.attributes === "marketplace"
        ? htpText(`${year} ${make} ${model} ${supplier.title}`)
        : `${year} ${make} ${model} ${supplier.title}`.trim();

    if (
      headings.length !== 1 ||
      controls.length !== 1 ||
      claim?.[1] !== id ||
      title !== expectedTitle
    ) {
      throw new Error("HeavyTruckParts native title, item ID and make/model control do not join.");
    }

    const attrValues: string[] = [];

    for (const match of card.matchAll(/(<span\b[^>]*>)([\s\S]*?)<\/span>/giu)) {
      if (htpHtmlAttribute(match[1] ?? "", "class") === "prod-attrib") {
        attrValues.push(htpText(match[2] ?? ""));
      }
    }

    const vins = attrValues.filter((value) => value.startsWith("VIN #:"));

    if (
      (supplier.attributes === "marketplace" ? vins.length > 1 : vins.length !== 1) ||
      (supplier.attributes === "vin-only" && attrValues.length !== 1)
    ) {
      throw new Error("HeavyTruckParts native VIN field is missing or ambiguous.");
    }

    const attrText = vins[0] ?? "";

    const specification = (label: string): string | null => {
      const values = attrValues.filter((value) => value.startsWith(`${label}:`));

      if (values.length > 1 && supplier.attributes === "marketplace") return null;

      if (values.length > 1) throw new Error(`HeavyTruckParts repeated ${label} attribute.`);

      return values[0]?.slice(label.length + 1).trim() || null;
    };

    const paragraphs: { readonly tag: string; readonly text: string }[] = [];

    for (const match of card.matchAll(/(<p\b[^>]*>)([\s\S]*?)<\/p>/giu)) {
      paragraphs.push({ tag: match[1] ?? "", text: htpText(match[2] ?? "") });
    }

    const priceTexts: string[] = [];
    const locationTexts: string[] = [];
    const descriptionParts: string[] = [];

    for (const p of paragraphs) {
      const cls = htpHtmlAttribute(p.tag, "class");

      if (cls === "product-price") priceTexts.push(p.text);
      else if (cls === "location") locationTexts.push(p.text);
      else if (
        cls === null &&
        !p.text.startsWith("VIN #:") &&
        (supplier.attributes === "vin-only" || !attrValues.includes(p.text)) &&
        p.text.length > 0
      ) {
        descriptionParts.push(p.text);
      }
    }

    if (supplier.attributes === "vehicle-specs") {
      if (priceTexts.length !== 1 || priceTexts[0] !== "Please Call") {
        throw new Error("HeavyTruckParts vehicle price scope changed; review donor eligibility.");
      }
    }

    if (locationTexts.length !== 1 || locationTexts[0] !== supplier.location) {
      throw new Error("HeavyTruckParts card physical owner or geography changed.");
    }

    const price = supplier.attributes === "marketplace" ? priceTexts.join(" ") : undefined;

    if (supplier.attributes === "marketplace") {
      if (price === undefined || !MARKETPLACE_PRICE_RE.test(price)) {
        throw new Error("HeavyTruckParts marketplace item price format changed.");
      }
    }

    const imageTag = /<img\b[^>]*>/iu.exec(card)?.[0] ?? "";
    const rawImage = imageTag.length > 0 ? htpHtmlAttribute(imageTag, "src") : null;
    const imageUrl = rawImage !== null && boundImage(rawImage, id) ? rawImage : null;

    const parsed: HtpParsedRecord = {
      id,
      url,
      year,
      make,
      model,
      vin: attrText.slice("VIN #:".length).trim(),
      description: descriptionParts.join(" "),
      price,
      imageUrl,
      engine: supplier.attributes === "vin-only" ? null : specification("Engine"),
      transmission: supplier.attributes === "vin-only" ? null : specification("Transmission"),
    };

    const cardError = supplier.validateCard?.(parsed) ?? null;

    if (cardError !== null) throw new Error(cardError);

    records.push(parsed);
  }

  return records;
}

interface HtpPageControls {
  readonly next: boolean;
  readonly last: number | null;
}

function parsePageControls(input: {
  readonly label: string;
  readonly page: number;
  readonly items: number;
  readonly anchors: readonly { readonly href: string; readonly text: string }[];
  readonly urlForPage: (page: number) => string;
}): HtpPageControls {
  const { label, page, items, anchors, urlForPage } = input;
  const nexts = new Set<string>();
  const lasts = new Set<string>();

  for (const anchor of anchors) {
    if (anchor.text === "Next") nexts.add(anchor.href);
    else if (anchor.text === "Last") lasts.add(anchor.href);
  }

  const pageNumber = (href: string): number | null => {
    for (let n = 1; n <= HTP_MAX_PAGE; n += 1) {
      if (urlForPage(n) === href) return n;
    }

    return null;
  };

  const nextHref = [...nexts][0];
  const nextPage = nexts.size === 1 && nextHref !== undefined ? pageNumber(nextHref) : null;

  if (nexts.size > 0 && nextPage !== page + 1) {
    throw new Error(
      `${label} Next pagination disagrees with page ${page} at ${urlForPage(page)}: expected one link to page ${page + 1}.`,
    );
  }

  const lastHref = [...lasts][0];
  const last = lasts.size === 1 && lastHref !== undefined ? pageNumber(lastHref) : null;

  if (lasts.size > 0 && (last === null || last === page)) {
    throw new Error(
      `${label} Last pagination disagrees with page ${page} at ${urlForPage(page)}: expected one link to another page of this query.`,
    );
  }

  const next = nexts.size > 0;

  if (next && items !== HTP_PAGE_SIZE) {
    throw new Error(
      `${label} page ${page} at ${urlForPage(page)} lists ${items} items and links Next; a page before the last must hold ${HTP_PAGE_SIZE}.`,
    );
  }

  if (!next && items === HTP_PAGE_SIZE) {
    throw new Error(
      `${label} page ${page} at ${urlForPage(page)} lists ${HTP_PAGE_SIZE} items without a Next link to page ${page + 1}.`,
    );
  }

  return { next, last };
}

function hasNoMatchesControl(region: string): boolean {
  const titles: string[] = [];

  for (const match of region.matchAll(/(<span\b[^>]*>)([\s\S]*?)<\/span>/giu)) {
    if (htpHtmlAttribute(match[1] ?? "", "class") === "bigtitle") {
      titles.push(htpText(match[2] ?? ""));
    }
  }

  return titles.length === 1 && titles[0] === "Sorry, no matches were found for: .";
}

function rowMakeSlug(url: string): string | null {
  const parsed = URL.parse(url);
  const make = parsed?.pathname.split("/")[2] ?? "";

  return HTP_MAKE_SLUG_RE.test(make) && make !== "Any" ? make : null;
}

function rowYearNum(yearRaw: string): number | null {
  const year = Number(yearRaw);

  return /^\d{4}$/u.test(yearRaw) && year >= HTP_YEAR_FLOOR && year <= HTP_YEAR_CEILING
    ? year
    : null;
}

function entryInQuery(
  entry: readonly [number | null, string | null, ...unknown[]],
  query: HtpSliceQuery,
): boolean {
  const [year, make] = entry;

  return (
    year !== null &&
    year >= query.start &&
    year <= query.end &&
    (query.make === null || make === query.make)
  );
}

function countInQuery(seen: { readonly [id: string]: HtpSeenEntry }, query: HtpSliceQuery): number {
  let count = 0;

  for (const entry of Object.values(seen)) {
    if (entryInQuery(entry, query)) count += 1;
  }

  return count;
}

function describeQuery(query: HtpSliceQuery): string {
  const span =
    query.start === query.end ? `year ${query.start}` : `years ${query.start}-${query.end}`;

  return query.make === null ? span : `${span} make ${query.make}`;
}

function yearRange(start: number, end: number): HtpSliceQuery[] {
  return start <= end ? [{ start, end, make: null }] : [];
}

function seedYearSlices(seen: { readonly [id: string]: HtpSeenEntry }): HtpSliceQuery[] {
  const counts = new Map<number, number>();

  for (const [year] of Object.values(seen)) {
    if (year !== null) counts.set(year, (counts.get(year) ?? 0) + 1);
  }

  const slices: HtpSliceQuery[] = [];
  let start = HTP_YEAR_FLOOR;
  let items = 0;

  for (let year = HTP_YEAR_FLOOR; year <= HTP_YEAR_CEILING; year += 1) {
    const n = counts.get(year) ?? 0;

    if (n > SEED_ITEMS) {
      if (start < year) slices.push({ start, end: year - 1, make: null });
      slices.push({ start: year, end: year, make: null });
      start = year + 1;
      items = 0;
    } else if (items + n > SEED_ITEMS) {
      slices.push({ start, end: year - 1, make: null });
      start = year;
      items = n;
    } else {
      items += n;
    }
  }

  if (start <= HTP_YEAR_CEILING) slices.push({ start, end: HTP_YEAR_CEILING, make: null });

  return slices;
}

function splitMultiYearSlice(
  seen: { readonly [id: string]: HtpSeenEntry },
  query: HtpSliceQuery,
): HtpSliceQuery[] {
  const years: number[] = [];

  for (const entry of Object.values(seen)) {
    if (entryInQuery(entry, query) && entry[0] !== null) years.push(entry[0]);
  }

  years.sort((a, b) => a - b);
  const middle = years[Math.floor((years.length - 1) / 2)] ?? query.start;

  if (years[0] === years.at(-1)) {
    return [
      ...yearRange(query.start, middle - 1),
      ...yearRange(middle, middle),
      ...yearRange(middle + 1, query.end),
    ];
  }

  const cut = Math.min(middle, query.end - 1);

  return [...yearRange(query.start, cut), ...yearRange(cut + 1, query.end)];
}

function checkLastLinks(
  lastLinks: readonly number[],
  items: number,
  label: string,
  counted: number | null,
): void {
  const listed = Math.max(1, Math.ceil(items / HTP_PAGE_SIZE));

  for (const last of lastLinks) {
    if (last !== listed && last !== counted) {
      throw new Error(
        `${label} Last pagination disagrees with the listing${counted === null ? "" : " and the store count"}: linked Last to page ${last}, but ${items} listed items end on page ${listed}${counted === null ? "" : ` and counted items on page ${counted}`}.`,
      );
    }
  }
}

type HtpReconcileResult =
  | { readonly kind: "ok" }
  | { readonly kind: "drift"; readonly reason: string }
  | { readonly kind: "error"; readonly reason: string };

function reconcileFinishedYard(active: HtpActiveYardState, label: string): HtpReconcileResult {
  for (const node of active.nodes) {
    const seenCount = countInQuery(active.seen, node.query);

    if (seenCount !== node.count) {
      const reason = `${label} ${describeQuery(node.query)} lists ${node.count} items, but the census read ${seenCount} distinct items.`;

      return seenCount > node.count || (node.refined && node.query.start < node.query.end)
        ? { kind: "drift", reason }
        : { kind: "error", reason };
    }
  }

  const leaves = active.nodes.filter((n) => !n.refined || n.query.start === n.query.end);

  for (const [id, entry] of Object.entries(active.seen)) {
    if (entry[0] !== null && !leaves.some((n) => entryInQuery(entry, n.query))) {
      return {
        kind: "error",
        reason: `${label} item ${id} has model year ${entry[0]}, which no reconciled year slice covers.`,
      };
    }
  }

  const totalDistinct = Object.keys(active.seen).length;

  if (totalDistinct !== active.listingRows) {
    const reason = `${label} census read ${totalDistinct} distinct items, but its listing holds ${active.listingRows} rows.`;

    return totalDistinct > active.listingRows
      ? { kind: "drift", reason }
      : { kind: "error", reason };
  }

  return { kind: "ok" };
}

function buildYardDefinition(source: IngestionSource, supplier: HtpSupplierConfig): YardDefinition {
  const region = Region.fromAbbr(supplier.yard.state);

  if (region === null) {
    throw new Error(`Unknown state abbreviation "${supplier.yard.state}" for ${supplier.code}.`);
  }

  return {
    code: supplier.code,
    name: supplier.yard.name,
    operator: supplier.yard.operator,
    address: supplier.yard.address,
    city: supplier.yard.city,
    state: region.abbr,
    stateName: region.name,
    postalCode: supplier.yard.postalCode,
    lat: supplier.yard.lat,
    lng: supplier.yard.lng,
    websiteUrl: supplier.yard.websiteUrl,
    phone: supplier.yard.phone,
    email: supplier.yard.email,
    service: YardService.resolve(source, supplier.code),
    initialMinimumCount: supplier.yard.minimum,
  };
}

function makeOwnerGuardPage(supplier: HtpSupplierConfig, url: string): PageRequest {
  return {
    key: `htp:${supplier.code}:owner-guard`,
    kind: "owner-guard",
    url,
    expectedMime: "text/html",
    followRedirects: false,
    deferrableStatuses: [...HTP_DEFERRABLE_STATUSES],
    yardCode: supplier.code,
  };
}

function makeStorePage(supplier: HtpSupplierConfig): PageRequest {
  return {
    key: `htp:${supplier.code}:store`,
    kind: "directory",
    url: htpStoreUrl(supplier),
    expectedMime: "text/html",
    followRedirects: false,
    deferrableStatuses: [...HTP_DEFERRABLE_STATUSES],
    yardCode: supplier.code,
  };
}

function makeListingPage(supplier: HtpSupplierConfig, page: number): PageRequest {
  return {
    key: `htp:${supplier.code}:listing:${page}`,
    kind: "listing",
    url: htpListingUrl(supplier, page),
    expectedMime: "text/html",
    followRedirects: false,
    deferrableStatuses: [...HTP_DEFERRABLE_STATUSES],
    yardCode: supplier.code,
  };
}

function makeSlicePage(
  supplier: HtpSupplierConfig,
  stepKind: "partition" | "probe",
  stepSeq: number,
  query: HtpSliceQuery,
  page: number,
): PageRequest {
  return {
    key: `htp:${supplier.code}:${stepKind}:${stepSeq}:${query.start}-${query.end}:${query.make ?? "Any"}:${page}`,
    kind: "listing",
    url: htpSliceUrl(supplier, query, page),
    expectedMime: "text/html",
    followRedirects: false,
    deferrableStatuses: [...HTP_DEFERRABLE_STATUSES],
    yardCode: supplier.code,
  };
}

function resolveVehicleFromRecord(
  source: IngestionSource,
  supplier: HtpSupplierConfig,
  record: HtpParsedRecord,
  maxYear: number,
  yard: YardDefinition,
):
  | { readonly kind: "accepted"; readonly vehicle: CensusVehicle }
  | { readonly kind: "rejected"; readonly reason: string; readonly obsVin: string | null } {
  const obsVin = inventoryVin(record.vin, record.year);
  const yearNum = /^\d{4}$/u.test(record.year) ? Number(record.year) : null;
  const customReject = supplier.rejectRecord?.(record, obsVin) ?? null;

  if (customReject !== null) {
    return { kind: "rejected", reason: customReject, obsVin };
  }

  const validVin =
    obsVin !== null && yearNum !== null
      ? supplier.requireVinCheckDigit && yearNum >= 1981
        ? inventoryVinWithCheckDigit(record.vin, record.year)
        : obsVin
      : null;

  if (
    validVin === null ||
    htpMissing(record.vin) ||
    yearNum === null ||
    yearNum < 1886 ||
    yearNum > maxYear ||
    htpMissing(record.make) ||
    htpMissing(record.model)
  ) {
    return { kind: "rejected", reason: "required-vehicle-identity", obsVin };
  }

  const make =
    supplier.makeAliases?.get(htpKey(record.make)) ?? normalizeCanonicalMake(record.make);

  return {
    kind: "accepted",
    vehicle: {
      source,
      vin: validVin,
      year: yearNum,
      make,
      model: record.model,
      color: null,
      stockNumber: null,
      imageUrl: record.imageUrl,
      availableDate: null,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? supplier.yard.lat,
      lng: yard.lng ?? supplier.yard.lng,
      section: null,
      row: null,
      space: null,
      detailsUrl: record.url,
      partsUrl: null,
      pricesUrl: null,
      engine: record.engine,
      trim: null,
      transmission: record.transmission,
    },
  };
}

type HtpAdvanceSliceResult =
  | {
      readonly kind: "continue";
      readonly nextState: HtpActiveYardState | null;
      readonly nextPage: PageRequest | null;
    }
  | { readonly kind: "drift"; readonly reason: string };

function advancePendingSlices(
  active: HtpActiveYardState,
  supplier: HtpSupplierConfig,
): HtpAdvanceSliceResult {
  const pending = [...active.pending];
  let stepSeq = active.stepSeq;

  for (;;) {
    const step = pending.shift();

    if (step === undefined) {
      const reconciled = reconcileFinishedYard(active, supplier.label);

      if (reconciled.kind === "drift") return { kind: "drift", reason: reconciled.reason };

      if (reconciled.kind === "error") throw new Error(reconciled.reason);

      return { kind: "continue", nextState: null, nextPage: null };
    }

    if (step.kind === "check") {
      const seenCount = countInQuery(active.seen, step.query);

      if (seenCount >= step.count) continue;

      if (step.probed) {
        throw new Error(
          `${supplier.label} ${describeQuery(step.query)} lists ${step.count} items, but its make slices, overlapping year windows and the listing show ${seenCount}.`,
        );
      }

      const probeWindows = [
        ...yearRange(Math.max(HTP_YEAR_FLOOR, step.query.start - 1), step.query.start),
        ...yearRange(step.query.start, Math.min(HTP_YEAR_CEILING, step.query.start + 1)),
      ].filter((w) => w.start < w.end);

      const additions: HtpPendingStep[] = [];

      for (const windowQuery of probeWindows) {
        additions.push({ kind: "probe", query: windowQuery });
      }

      additions.push({ ...step, probed: true });
      pending.unshift(...additions);
      continue;
    }

    stepSeq += 1;

    return {
      kind: "continue",
      nextState: {
        ...active,
        phase: "slices",
        curPage: 0,
        curRows: 0,
        curLastLinks: [],
        pending,
        currentStep: step,
        stepSeq,
      },
      nextPage: makeSlicePage(supplier, step.kind, stepSeq, step.query, 1),
    };
  }
}

export function createHeavyTruckPartsSource(
  config: HtpSourceConfig,
): SourceDefinition<HtpEmittedRow, HtpPlatformState> {
  const yards = config.suppliers.map((s) => buildYardDefinition(config.source, s));
  const supplierByCode = new Map(config.suppliers.map((s) => [s.code, s] as const));
  const yardByCode = new Map(yards.map((y) => [y.code, y] as const));

  return {
    source: config.source,
    yards: { kind: "static", yards },
    site: {
      baseUrl: HTP_ORIGIN,
      platform: "heavytruckparts",
      sharedOriginGroup: "heavytruckparts",
      transport: "http",
      pacing: "end-to-start",
      limits: {
        spacingMs: documentedOverride(
          1_500,
          "Measured 1.5s end-to-start spacing across HeavyTruckParts sources (14/14 HTTP 200 on 2026-12-31).",
        ),
      },
    },

    start() {
      const pages: PageRequest[] = [];

      for (const supplier of config.suppliers) {
        pages.push(
          supplier.ownerGuard !== undefined
            ? makeOwnerGuardPage(supplier, supplier.ownerGuard.url)
            : makeStorePage(supplier),
        );
      }

      return { pages, initialState: { active: null } };
    },

    read(page, body, ctx): ReadOutcome<HtpEmittedRow, HtpPlatformState> {
      const yardCode = page.yardCode ?? "";
      const supplier = supplierByCode.get(yardCode);
      const yard = yardByCode.get(yardCode);

      if (supplier === undefined || yard === undefined) {
        throw new Error(`Unknown HeavyTruckParts supplier yard "${yardCode}".`);
      }

      if (isHtpChallengeHtml(body.body)) {
        return {
          retryable: {
            kind: "soft-blocked",
            reason: `${supplier.label} blocked by HTTP 200 Client Challenge interstitial (${htpHtmlDiagnostics(body.body)}).`,
          },
        };
      }

      if (page.kind === "owner-guard") {
        if (supplier.ownerGuard === undefined) {
          throw new Error(`Unexpected owner-guard page for ${supplier.label}.`);
        }

        const guardError = supplier.ownerGuard.verify(body.body);

        if (guardError !== null) {
          return {
            yardGuardFailure: {
              yardCode: supplier.code,
              reason: "owner-or-config-changed",
              detail: guardError,
            },
          };
        }

        return {
          next: [makeStorePage(supplier)],
          nextPlacement: "front",
        };
      }

      if (page.kind === "directory") {
        const storeRes = parseHtpStorePage(body.body, supplier);

        if (!storeRes.ok) {
          return {
            yardGuardFailure: {
              yardCode: supplier.code,
              reason: "owner-or-config-changed",
              detail: storeRes.detail,
            },
          };
        }

        const freshActive: HtpActiveYardState = {
          yardCode: supplier.code,
          storeTotal: storeRes.total,
          phase: "listing",
          curPage: 0,
          curRows: 0,
          curLastLinks: [],
          listingRows: 0,
          pending: [],
          currentStep: null,
          nodes: [],
          stepSeq: 0,
          seen: {},
          vinStatus: {},
        };

        return {
          contacts: pageContacts(supplier.code, body.body, supplier.contactFields),
          next: [makeListingPage(supplier, 1)],
          nextPlacement: "front",
          state: { active: freshActive },
        };
      }

      const active = ctx.state.active;

      if (active === null || active.yardCode !== supplier.code) {
        throw new Error(`${supplier.label} census lost its active yard state.`);
      }

      const html = htpDocument(body.body);
      const regions = htpDivs(html, "search_result_div");
      const region = regions[0];

      if (regions.length !== 1 || region === undefined) {
        throw new Error(
          `${supplier.label} inventory region at ${page.url} is missing or repeated (regions=${regions.length}, ${htpHtmlDiagnostics(html)}).`,
        );
      }

      const records = parseHtpCards(region, supplier);
      const pageIds = new Set(records.map((r) => r.id));

      if (pageIds.size !== records.length) {
        throw new Error(`${supplier.label} page ${page.url} repeats an item.`);
      }

      const nextPageNum = active.curPage + 1;
      const isListing = active.phase === "listing";
      const currentStep = active.currentStep;

      if (!isListing && currentStep === null) {
        throw new Error(`${supplier.label} slice phase is missing its active query.`);
      }

      const urlForPage = (n: number) =>
        isListing || currentStep === null
          ? htpListingUrl(supplier, n)
          : htpSliceUrl(supplier, currentStep.query, n);

      const controls = parsePageControls({
        label: supplier.label,
        page: nextPageNum,
        items: records.length,
        anchors: htpAnchors(region),
        urlForPage,
      });

      if (records.length === 0 && nextPageNum === 1) {
        if (isListing) {
          throw new Error(
            `${supplier.label} listing page 1 at ${page.url} lists no items, though the store page counts ${active.storeTotal}.`,
          );
        }

        if (!hasNoMatchesControl(region)) {
          throw new Error(
            `${supplier.label} slice page ${page.url} lists no items and lacks the native no-matches control.`,
          );
        }
      }

      if (!isListing && currentStep !== null) {
        for (const record of records) {
          const entry: readonly [number | null, string | null] = [
            rowYearNum(record.year),
            rowMakeSlug(record.url),
          ];

          if (!entryInQuery(entry, currentStep.query)) {
            throw new Error(
              `${supplier.label} slice ${page.url} lists item ${record.id} of year ${JSON.stringify(record.year)} outside ${describeQuery(currentStep.query)}.`,
            );
          }
        }
      }

      const maxYear =
        supplier.maxYearMode === "fetched-plus-one"
          ? new Date(body.fetchedAt).getUTCFullYear() + 1
          : 2100;

      const seenMap = new Map(Object.entries(active.seen));
      const vinStatusMap = new Map(Object.entries(active.vinStatus));
      const cars: RawRowObservation<HtpEmittedRow>[] = [];
      const rejected: RejectedRowObservation[] = [];

      for (const record of records) {
        const currentVinKey = htpKey(record.vin);
        const priorSeen = seenMap.get(record.id);

        if (priorSeen !== undefined) {
          if (priorSeen[2] !== currentVinKey) {
            return {
              retryable: {
                kind: "census-drift",
                reason: `${supplier.label} item ${record.id} changed VIN mid-crawl (${JSON.stringify(priorSeen[2])} -> ${JSON.stringify(currentVinKey)}).`,
              },
            };
          }

          continue;
        }

        seenMap.set(record.id, [rowYearNum(record.year), rowMakeSlug(record.url), currentVinKey]);

        if (supplier.excludeRecord !== undefined && supplier.excludeRecord(record) !== null) {
          continue;
        }

        const classified = resolveVehicleFromRecord(config.source, supplier, record, maxYear, yard);

        if (classified.kind === "rejected") {
          const obsVin = classified.obsVin;

          if (obsVin !== null) {
            const prevStatus = vinStatusMap.get(obsVin);

            if (prevStatus !== undefined && prevStatus !== "REJECTED") {
              throw new Error(`${supplier.label} rejected identity overlaps an eligible item.`);
            }

            vinStatusMap.set(obsVin, "REJECTED");
          }

          rejected.push({
            yardCode: supplier.code,
            vin: obsVin,
            reason: classified.reason,
            context: {
              partialVin: record.vin || null,
              year: rowYearNum(record.year),
              make: record.make || null,
              model: record.model || null,
            },
          });
          continue;
        }

        const { vehicle } = classified;
        const sig = `${vehicle.year}|${htpKey(vehicle.make)}|${htpKey(vehicle.model)}`;
        const prevStatus = vinStatusMap.get(vehicle.vin);

        if (prevStatus === "REJECTED") {
          throw new Error(`${supplier.label} rejected identity overlaps an eligible item.`);
        }

        if (prevStatus !== undefined && prevStatus !== sig) {
          throw new Error(`${supplier.label} separate items conflict on one VIN.`);
        }

        vinStatusMap.set(vehicle.vin, sig);
        cars.push({
          yardCode: supplier.code,
          identityKey: record.id,
          row: { record, maxYear },
        });
      }

      const seen = Object.fromEntries(seenMap);
      const vinStatus = Object.fromEntries(vinStatusMap);

      const curRows = active.curRows + records.length;

      const curLastLinks =
        controls.last !== null && !active.curLastLinks.includes(controls.last)
          ? [...active.curLastLinks, controls.last]
          : active.curLastLinks;

      if (controls.next) {
        const updatedActive: HtpActiveYardState = {
          ...active,
          curPage: nextPageNum,
          curRows,
          curLastLinks,
          seen,
          vinStatus,
        };

        const followUp =
          isListing || currentStep === null
            ? makeListingPage(supplier, nextPageNum + 1)
            : makeSlicePage(
                supplier,
                currentStep.kind,
                active.stepSeq,
                currentStep.query,
                nextPageNum + 1,
              );

        return {
          cars,
          rejected,
          empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
          next: [followUp],
          nextPlacement: "front",
          state: { active: updatedActive },
        };
      }

      if (isListing) {
        const countedLast = Math.max(1, Math.ceil(active.storeTotal / HTP_PAGE_SIZE));
        checkLastLinks(curLastLinks, curRows, supplier.label, countedLast);

        const tolerance = htpStoreTolerance(active.storeTotal);

        const lastNonEmptyPage =
          records.length === 0 && nextPageNum > 1 ? nextPageNum - 1 : nextPageNum;

        const countsMessage = `${supplier.label} store page counts ${active.storeTotal} items, but the listing holds ${curRows} through ${htpListingUrl(supplier, lastNonEmptyPage)}`;

        if (Math.abs(curRows - active.storeTotal) > tolerance) {
          throw new Error(`${countsMessage}; only a ${tolerance}-item difference is tolerated.`);
        }

        const warnings =
          curRows !== active.storeTotal
            ? [`${countsMessage}; accepted within the ${tolerance}-item store count tolerance.`]
            : undefined;

        const seeded: HtpPendingStep[] = [];

        for (const query of seedYearSlices(seen)) {
          seeded.push({ kind: "partition", query });
        }

        const afterListing: HtpActiveYardState = {
          ...active,
          phase: "slices",
          curPage: 0,
          curRows: 0,
          curLastLinks: [],
          listingRows: curRows,
          pending: seeded,
          currentStep: null,
          nodes: [],
          seen,
          vinStatus,
        };

        const advanced = advancePendingSlices(afterListing, supplier);

        if (advanced.kind === "drift") {
          return {
            warnings,
            retryable: { kind: "census-drift", reason: advanced.reason },
          };
        }

        return {
          cars,
          rejected,
          warnings,
          empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
          next: advanced.nextPage !== null ? [advanced.nextPage] : undefined,
          nextPlacement: "front",
          state: { active: advanced.nextState },
        };
      }

      if (currentStep === null) {
        throw new Error(`${supplier.label} slice step missing at chain completion.`);
      }

      checkLastLinks(curLastLinks, curRows, supplier.label, null);

      const nodes = [...active.nodes];
      const pending = [...active.pending];

      if (currentStep.kind === "partition") {
        const q = currentStep.query;
        const seenInSlice = countInQuery(seen, q);

        if (curRows === 0 && seenInSlice > 1) {
          throw new Error(
            `${supplier.label} ${describeQuery(q)} lists no items at ${page.url}, though the listing showed ${seenInSlice} of them.`,
          );
        }

        if (seenInSlice >= curRows || q.make !== null) {
          nodes.push({ query: q, count: curRows, refined: false });
        } else {
          nodes.push({ query: q, count: curRows, refined: true });

          if (q.start < q.end) {
            const halves: HtpPendingStep[] = [];

            for (const sub of splitMultiYearSlice(seen, q)) {
              halves.push({ kind: "partition", query: sub });
            }

            pending.unshift(...halves);
          } else {
            const makes = new Set<string>();

            for (const entry of Object.values(seen)) {
              if (entryInQuery(entry, q) && entry[1] !== null) makes.add(entry[1]);
            }

            const makeSteps: HtpPendingStep[] = [];

            for (const make of [...makes].sort()) {
              makeSteps.push({
                kind: "partition",
                query: { start: q.start, end: q.end, make },
              });
            }

            makeSteps.push({ kind: "check", query: q, count: curRows, probed: false });
            pending.unshift(...makeSteps);
          }
        }
      }

      const afterSlice: HtpActiveYardState = {
        ...active,
        curPage: 0,
        curRows: 0,
        curLastLinks: [],
        pending,
        currentStep: null,
        nodes,
        seen,
        vinStatus,
      };

      const advanced = advancePendingSlices(afterSlice, supplier);

      if (advanced.kind === "drift") {
        return {
          retryable: { kind: "census-drift", reason: advanced.reason },
        };
      }

      return {
        cars,
        rejected,
        empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
        next: advanced.nextPage !== null ? [advanced.nextPage] : undefined,
        nextPlacement: "front",
        state: { active: advanced.nextState },
      };
    },

    toVehicle(row, yard) {
      const supplier = supplierByCode.get(yard.code);

      if (supplier === undefined) {
        return VehicleResult.rejected(`Unknown HTP supplier yard "${yard.code}".`);
      }

      const classified = resolveVehicleFromRecord(
        config.source,
        supplier,
        row.record,
        row.maxYear,
        yard,
      );

      if (classified.kind === "rejected") {
        return VehicleResult.rejected(classified.reason, classified.obsVin ?? undefined, {
          partialVin: row.record.vin || null,
          year: rowYearNum(row.record.year),
          make: row.record.make || null,
          model: row.record.model || null,
        });
      }

      return VehicleResult.accepted(classified.vehicle);
    },
  };
}
