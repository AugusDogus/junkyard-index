import {
  Schema,
  VehicleResult,
  YardService,
  detachHtmlString,
  documentedOverride,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  parseHtmlStream,
  readSelectOptions,
  type IngestionSource,
  type PageBody,
  type PageRequest,
  type PhotoMirrorRequest,
  type RawRowObservation,
  type RejectedRowObservation,
  type SourceDefinition,
  type UserAgentProfile,
  type YardDefinition,
} from "../engine/public.ts";

export type YardConnectProPhotoPolicy =
  | { readonly kind: "yardsmart-active-storage" }
  | { readonly kind: "direct-https"; readonly allowedHosts: readonly string[] };

export interface YardConnectProYardConfig {
  readonly code: string;
  readonly name: string;
  readonly operator: string | null;
  readonly address: string | null;
  readonly city: string;
  readonly state: string;
  readonly stateName: string;
  readonly postalCode: string | null;
  readonly lat: number;
  readonly lng: number;
  readonly websiteUrl: string | null;
  readonly phone: string | null;
  readonly email: string | null;
  readonly initialMinimumCount: number;
  /** Form parameter value sent for this yard (e.g. "South", "Lincoln", "Flagstaff"). */
  readonly locationParamValue?: string | undefined;
  /** Expected Location column/card label for cross-yard provenance checks (e.g. "Omaha South"). */
  readonly tableLocationLabel?: string | undefined;
}

export interface YardConnectProConfig {
  readonly source: IngestionSource;
  readonly label: string;
  readonly origin: string;
  readonly searchPath: string;
  readonly locationParam?: string | undefined;
  readonly locationSelectName?: string | undefined;
  readonly photoPolicy: YardConnectProPhotoPolicy;
  readonly partsUrl?: string | null | undefined;
  readonly pricesUrl?: string | null | undefined;
  readonly yards: readonly YardConnectProYardConfig[];
  readonly minMakeOptions?: number | undefined;
  readonly userAgentProfile?: UserAgentProfile | undefined;
}

export interface YardConnectProRow {
  readonly stockNumber: string;
  readonly year: number | null;
  readonly make: string | null;
  readonly model: string | null;
  readonly color: string | null;
  readonly engine: string | null;
  readonly transmission: string | null;
  readonly row: string | null;
  readonly availableDate: string | null;
  readonly imageUrl: string | null;
}

export type YardConnectProState = {
  readonly ajaxUrl: string | null;
  readonly nonce: string | null;
  readonly knownMakes: readonly string[];
  readonly pageParamKey: string | null;
  readonly pageSizeByYard: Readonly<Record<string, number>>;
};

export interface YardConnectBootstrap {
  readonly ajaxUrl: string;
  readonly nonce: string;
  readonly knownMakes: readonly string[];
  readonly locationOptions: readonly { readonly value: string; readonly label: string }[];
}

export interface YardConnectTableRow {
  readonly index: number;
  readonly stockNumber: string | null;
  readonly location: string | null;
  readonly make: string | null;
  readonly model: string | null;
  readonly year: number | null;
  readonly color: string | null;
  readonly engine: string | null;
  readonly transmission: string | null;
  readonly row: string | null;
  readonly availableDate: string | null;
  readonly photoUrl: string | null;
  readonly hasNoImagePlaceholder: boolean;
}

export interface YardConnectGridCard {
  readonly index: number;
  readonly stockNumber: string | null;
  readonly title: string;
  readonly location: string | null;
  readonly color: string | null;
  readonly engine: string | null;
  readonly transmission: string | null;
  readonly row: string | null;
  readonly availableDate: string | null;
  readonly photoUrl: string | null;
  readonly isNoGallery: boolean;
}

export type YardConnectAjaxPage =
  | { readonly kind: "empty" }
  | {
      readonly kind: "populated";
      readonly tableRows: readonly YardConnectTableRow[];
      readonly gridCards: readonly YardConnectGridCard[];
      readonly pageParamKey: string | null;
      readonly currentPage: number | null;
      readonly maxPage: number;
    };

const YardConnectPublicSchema = Schema.Struct({
  ajax_url: Schema.NonEmptyString,
  nonce: Schema.NonEmptyString,
});

const decodeYardConnectPublic = Schema.decodeUnknownSync(
  Schema.fromJsonString(YardConnectPublicSchema),
);

const RailsSignedPayloadSchema = Schema.Struct({
  _rails: Schema.Struct({
    message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
    pur: Schema.Literals(["blob_id", "variation"]),
  }),
});

const decodeRailsPayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(RailsSignedPayloadSchema),
);

const NONCE_RE = /^[a-f0-9]{1,128}$/iu;
const PLACEHOLDER_PATH_RE = /(?:photo-not-available|no-image|placeholder)/iu;
const DIRECT_IMAGE_EXT_RE = /\.(?:jpe?g|png|webp)$/iu;
const EMPTY_NOTICE_RE = /^no\s+vehicles?\s+found\.?$/iu;
const PAGE_LINK_RE = /(paged_[a-zA-Z0-9_-]+)=(\d+)/u;
const PAGE_KEY_RE = /^[^:]+:yard:([^:]+):page:(\d+)$/u;

function normalizeSpace(raw: string): string {
  return raw.replace(/\s+/gu, " ").trim();
}

function normalizeUpper(raw: string): string {
  return normalizeSpace(raw).toUpperCase();
}

function safeCodePoint(code: number): string {
  if (!Number.isSafeInteger(code) || code <= 0 || code > 0x10ffff) return "";

  if (code >= 0xd800 && code <= 0xdfff) return "";

  return String.fromCodePoint(code);
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#0*39;|&apos;/giu, "'")
    .replace(/&#(\d+);/gu, (_, dec: string) => safeCodePoint(Number.parseInt(dec, 10)))
    .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => safeCodePoint(Number.parseInt(hex, 16)));
}

function stripTagsText(raw: string): string {
  return normalizeSpace(decodeHtmlEntities(raw.replace(/<[^>]+>/gu, " ")));
}

function hasCssClass(classAttr: string | undefined, target: string): boolean {
  if (classAttr === undefined || classAttr.length === 0) return false;

  return classAttr.split(/\s+/u).includes(target);
}

function parseYearText(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();

  if (!/^\d{4}$/u.test(trimmed)) return null;
  const year = Number.parseInt(trimmed, 10);

  return Number.isInteger(year) && year >= 1886 && year <= 2100 ? year : null;
}

function formatCalendarDate(year: number, month: number, day: number): string | null {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }

  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function parseYardConnectDate(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = normalizeSpace(raw);

  if (trimmed.length === 0) return null;

  const isoMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/u.exec(trimmed);

  if (isoMatch?.[1] && isoMatch[2] && isoMatch[3]) {
    return formatCalendarDate(
      Number.parseInt(isoMatch[1], 10),
      Number.parseInt(isoMatch[2], 10),
      Number.parseInt(isoMatch[3], 10),
    );
  }

  const usMatch = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/u.exec(trimmed);

  if (usMatch?.[1] && usMatch[2] && usMatch[3]) {
    const month = Number.parseInt(usMatch[1], 10);
    const day = Number.parseInt(usMatch[2], 10);
    const yearToken = usMatch[3];
    const yearNum = Number.parseInt(yearToken, 10);

    const year =
      yearToken.length === 2 ? (yearNum >= 80 ? 1900 + yearNum : 2000 + yearNum) : yearNum;

    return formatCalendarDate(year, month, day);
  }

  return null;
}

function decodeRailsSegment(
  signed: string,
): { readonly message: string; readonly pur: string } | null {
  if (!/^[A-Za-z0-9_+=-]+--[a-f0-9]{40,128}$/u.test(signed)) return null;
  const head = signed.split("--")[0];

  if (head === undefined) return null;

  const b64 = head.replaceAll("-", "+").replaceAll("_", "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);

  try {
    return decodeRailsPayload(atob(padded))._rails;
  } catch {
    return null;
  }
}

/** Validates an expiring YardSmart ActiveStorage signed redirect URL for R2 photo mirroring. */
export function validateYardSmartActiveStorageUrl(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();

  if (trimmed.length === 0) return null;
  const parsed = URL.parse(trimmed);

  if (
    parsed === null ||
    parsed.origin !== "https://api.yardsmartapp.com" ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    return null;
  }

  const reprMatch =
    /^\/rails\/active_storage\/representations\/redirect\/([^/]+)\/([^/]+)\/[^/]+$/u.exec(
      parsed.pathname,
    );

  if (reprMatch?.[1] !== undefined && reprMatch[2] !== undefined) {
    const blob = decodeRailsSegment(reprMatch[1]);
    const variation = decodeRailsSegment(reprMatch[2]);

    return blob?.pur === "blob_id" && variation?.pur === "variation" ? parsed.href : null;
  }

  const blobMatch = /^\/rails\/active_storage\/blobs\/redirect\/([^/]+)\/[^/]+$/u.exec(
    parsed.pathname,
  );

  if (blobMatch?.[1] !== undefined) {
    const blob = decodeRailsSegment(blobMatch[1]);

    return blob?.pur === "blob_id" ? parsed.href : null;
  }

  return null;
}

export function validateYardConnectDirectPhotoUrl(
  raw: string | null,
  allowedHosts: readonly string[],
): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();

  if (trimmed.length === 0) return null;
  const parsed = URL.parse(trimmed);

  if (
    parsed === null ||
    parsed.protocol !== "https:" ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    !allowedHosts.includes(parsed.hostname) ||
    !DIRECT_IMAGE_EXT_RE.test(parsed.pathname) ||
    PLACEHOLDER_PATH_RE.test(parsed.pathname)
  ) {
    return null;
  }

  parsed.hash = "";
  parsed.search = "";

  return parsed.href;
}

interface PhotoDelivery {
  readonly imageUrl: string | null;
  readonly photoMirror: PhotoMirrorRequest | undefined;
}

function resolvePhotoDelivery(
  rawPhotoUrl: string | null,
  policy: YardConnectProPhotoPolicy,
): PhotoDelivery {
  if (rawPhotoUrl === null) {
    return { imageUrl: null, photoMirror: undefined };
  }

  if (policy.kind === "yardsmart-active-storage") {
    const validated = validateYardSmartActiveStorageUrl(rawPhotoUrl);

    return {
      imageUrl: null,
      photoMirror: validated !== null ? { sourceUrl: validated } : undefined,
    };
  }

  return {
    imageUrl: validateYardConnectDirectPhotoUrl(rawPhotoUrl, policy.allowedHosts),
    photoMirror: undefined,
  };
}

function extractBalancedJsonObject(source: string, startIndex: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIndex; i < source.length; i += 1) {
    const ch = source[i];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }

      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;

      if (depth === 0) {
        return source.slice(startIndex, i + 1);
      }
    }
  }

  return null;
}

interface YardConnectPublicPayload {
  readonly ajaxUrl: string;
  readonly nonce: string;
}

function extractYardConnectPublicPayload(html: string, label: string): YardConnectPublicPayload {
  const withoutComments = html.replace(/<!--[\s\S]*?-->/gu, "");
  let rawJson: string | null = null;

  for (const scriptMatch of withoutComments.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/giu)) {
    const scriptBody = scriptMatch[1] ?? "";
    const assignMatch = /\byardconnectPublic\s*=\s*\{/u.exec(scriptBody);

    if (assignMatch === null) continue;

    const braceIndex = assignMatch.index + assignMatch[0].length - 1;
    const candidate = extractBalancedJsonObject(scriptBody, braceIndex);

    if (candidate !== null) {
      rawJson = candidate;
      break;
    }
  }

  if (rawJson === null) {
    throw new Error(`${label} search page is missing yardconnectPublic bootstrap payload.`);
  }

  let parsed: typeof YardConnectPublicSchema.Type;

  try {
    parsed = decodeYardConnectPublic(rawJson);
  } catch (cause) {
    throw new Error(
      `${label} yardconnectPublic payload failed schema validation: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  const nonce = parsed.nonce.trim();

  if (!NONCE_RE.test(nonce)) {
    throw new Error(`${label} yardconnectPublic.nonce "${nonce}" is not a valid hex nonce.`);
  }

  return { ajaxUrl: parsed.ajax_url.trim(), nonce };
}

function extractLocationOptionPairs(
  html: string,
  selectName: string,
  label: string,
): readonly { readonly value: string; readonly label: string }[] {
  const escaped = selectName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

  const selectRe = new RegExp(
    `<select\\b[^>]*\\bname\\s*=\\s*["']?${escaped}["']?[^>]*>([\\s\\S]*?)<\\/select\\s*>`,
    "iu",
  );

  const match = selectRe.exec(html);

  if (match?.[1] === undefined) {
    throw new Error(`${label} search page is missing complete <select name="${selectName}">.`);
  }

  const pairs: { readonly value: string; readonly label: string }[] = [];
  const seen = new Set<string>();

  for (const opt of match[1].matchAll(
    /<option\b[^>]*\bvalue\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/option\s*>/giu,
  )) {
    const value = normalizeSpace(decodeHtmlEntities(opt[1] ?? ""));
    const optLabel = stripTagsText(opt[2] ?? "");

    if (value.length === 0 || /^all$/iu.test(value) || /^select\b/iu.test(value)) continue;

    if (!seen.has(value)) {
      seen.add(value);
      pairs.push({ value, label: optLabel.length > 0 ? optLabel : value });
    }
  }

  return pairs;
}

export function parseYardConnectBootstrap(
  html: string,
  config: YardConnectProConfig,
): YardConnectBootstrap {
  if (!/<\/html\s*>/iu.test(html)) {
    throw new Error(`${config.label} search page is truncated (missing </html>).`);
  }

  const payload = extractYardConnectPublicPayload(html, config.label);
  const expectedOrigin = URL.parse(config.origin)?.origin;
  const parsedAjax = URL.parse(payload.ajaxUrl, config.origin);

  if (
    expectedOrigin === undefined ||
    parsedAjax === null ||
    parsedAjax.origin !== expectedOrigin ||
    !parsedAjax.pathname.endsWith("/admin-ajax.php")
  ) {
    throw new Error(
      `${config.label} yardconnectPublic.ajax_url "${payload.ajaxUrl}" moved off ${config.origin}.`,
    );
  }

  const makeSelect = readSelectOptions(html, "make");

  if (makeSelect === null || !makeSelect.complete) {
    throw new Error(`${config.label} search page is missing complete <select name="make">.`);
  }

  const knownMakes: string[] = [];

  for (const option of makeSelect.options) {
    if (!/^all$/iu.test(option) && !/^select\b/iu.test(option)) {
      knownMakes.push(option);
    }
  }

  const minMakes = config.minMakeOptions ?? 5;

  if (knownMakes.length < minMakes) {
    throw new Error(
      `${config.label} make dropdown returned ${knownMakes.length} makes; expected at least ${minMakes}.`,
    );
  }

  let locationOptions: readonly { readonly value: string; readonly label: string }[] = [];

  if (config.locationSelectName !== undefined) {
    locationOptions = extractLocationOptionPairs(html, config.locationSelectName, config.label);

    const configuredByParam = new Map<string, YardConnectProYardConfig>();

    for (const yard of config.yards) {
      const paramValue = yard.locationParamValue?.trim() ?? "";

      if (paramValue.length === 0) {
        throw new Error(
          `${config.label} yard "${yard.code}" is missing locationParamValue for select "${config.locationSelectName}".`,
        );
      }

      configuredByParam.set(normalizeUpper(paramValue), yard);
    }

    const seenConfigured = new Set<string>();

    for (const option of locationOptions) {
      const key = normalizeUpper(option.value);

      if (!configuredByParam.has(key)) {
        throw new Error(
          `${config.label} location dropdown returned unconfigured location "${option.value}" ("${option.label}").`,
        );
      }

      seenConfigured.add(key);
    }

    for (const [key, yard] of configuredByParam) {
      if (!seenConfigured.has(key)) {
        throw new Error(
          `${config.label} configured yard "${yard.code}" (param "${yard.locationParamValue ?? ""}") disappeared from location dropdown.`,
        );
      }
    }
  }

  return {
    ajaxUrl: parsedAjax.href,
    nonce: payload.nonce,
    knownMakes,
    locationOptions,
  };
}

interface ColumnMap {
  readonly image: number;
  readonly location: number;
  readonly make: number;
  readonly model: number;
  readonly year: number;
  readonly color: number;
  readonly engine: number;
  readonly transmission: number;
  readonly row: number;
  readonly dateSet: number;
  readonly stock: number;
}

function mapTableHeaders(headers: readonly string[], label: string): ColumnMap {
  const find = (pattern: RegExp): number => headers.findIndex((h) => pattern.test(h));

  const map: ColumnMap = {
    image: find(/^(?:image|photo|thumb(?:nail)?)$/iu),
    location: find(/^location$/iu),
    make: find(/^make$/iu),
    model: find(/^model$/iu),
    year: find(/^year$/iu),
    color: find(/^color$/iu),
    engine: find(/^engine$/iu),
    transmission: find(/^trans(?:mission)?$/iu),
    row: find(/^(?:yard\s*)?row$/iu),
    dateSet: find(/^date(?:\s*set)?$/iu),
    stock: find(/^stock(?:\s*(?:#|number))?$/iu),
  };

  if (map.make < 0 || map.model < 0 || map.year < 0) {
    throw new Error(
      `${label} YardConnect table is missing required Make/Model/Year headers; got [${headers.join(", ")}].`,
    );
  }

  return map;
}

export async function parseYardConnectAjaxHtml(
  html: string,
  options: { readonly label: string },
): Promise<YardConnectAjaxPage> {
  return parseYardConnectAjaxResponse(
    {
      finalUrl: "",
      status: 200,
      fetchedAt: 0,
      cache: { cfCacheStatus: null, ageSeconds: null },
      contentType: "text/html",
      bytes: html.length,
      body: html,
    },
    options,
  );
}

export async function parseYardConnectAjaxResponse(
  body: PageBody,
  options: { readonly label: string },
): Promise<YardConnectAjaxPage> {
  let tableFound = false;
  let tableClosed = false;
  let tableDepth = 0;
  let inTr = false;
  let rowHasTh = false;
  let rowHasTd = false;
  let cellIndex = -1;
  let inCell = false;
  let isThumbCell = false;
  let cellTextParts: string[] = [];
  let rowCells: string[] = [];
  let rowThumbStock: string | null = null;
  let rowThumbDataFull: string | null = null;
  let rowThumbImgSrc: string | null = null;
  let rowHasNoImagePlaceholder = false;
  let headerNames: string[] | null = null;
  let colMap: ColumnMap | null = null;
  const tableRows: YardConnectTableRow[] = [];

  let gridFound = false;
  let gridClosed = false;
  let gridDepth = 0;
  let cardDepth = 0;
  let cardImgDepth = 0;
  let hiddenGalleryDepth = 0;
  let inCardTitle = false;
  let inCardDetail = false;
  let inCardDetailLabel = false;
  let cardStockAttr: string | null = null;
  let cardIsNoGallery = false;
  let cardDataFull: string | null = null;
  let cardImgSrc: string | null = null;
  let cardTitleParts: string[] = [];
  let cardDetailLabelParts: string[] = [];
  let cardDetailValueParts: string[] = [];
  let cardDetails = new Map<string, string>();
  const gridCards: YardConnectGridCard[] = [];

  let paginationDepth = 0;
  let inCurrentPageSpan = false;
  let currentPageParts: string[] = [];
  let pageParamKey: string | null = null;
  let currentPage: number | null = null;
  let maxPage = 1;

  let outsideTextLen = 0;
  const outsideTextParts: string[] = [];

  const getCell = (cells: readonly string[], idx: number): string | null => {
    if (idx < 0) return null;
    const value = cells[idx];

    return value !== undefined && value.length > 0 ? value : null;
  };

  await parseHtmlStream(body, {
    onOpenTag(tag, attribs) {
      const cls = attribs.class;

      if (tag === "table" && !tableFound && hasCssClass(cls, "yardconnect-vehicles-table")) {
        tableFound = true;
        tableDepth = 1;

        return;
      }

      if (tableDepth > 0) {
        if (tag === "table") {
          tableDepth += 1;

          return;
        }

        if (tableDepth === 1 && tag === "tr") {
          inTr = true;
          rowHasTh = false;
          rowHasTd = false;
          cellIndex = -1;
          rowCells = [];
          rowThumbStock = null;
          rowThumbDataFull = null;
          rowThumbImgSrc = null;
          rowHasNoImagePlaceholder = false;

          return;
        }

        if (tableDepth === 1 && inTr && (tag === "th" || tag === "td")) {
          if (tag === "th") rowHasTh = true;
          else rowHasTd = true;
          cellIndex += 1;
          inCell = true;
          cellTextParts = [];
          isThumbCell =
            tag === "td" &&
            (hasCssClass(cls, "thumbnail") ||
              (colMap !== null && colMap.image >= 0
                ? cellIndex === colMap.image
                : cellIndex === 0));

          return;
        }

        if (tableDepth === 1 && inCell && isThumbCell) {
          if (hasCssClass(cls, "yardconnect-no-image-placeholder")) {
            rowHasNoImagePlaceholder = true;
          }

          const stk = attribs["data-stock-number"]?.trim();

          if (stk && rowThumbStock === null) {
            rowThumbStock = detachHtmlString(stk);
          }

          const full = attribs["data-full"]?.trim();

          if (full && rowThumbDataFull === null) {
            rowThumbDataFull = detachHtmlString(full);
          }

          if (tag === "img") {
            const src = attribs.src?.trim();

            if (src && rowThumbImgSrc === null) {
              rowThumbImgSrc = detachHtmlString(src);
            }
          }
        }

        if (tag === "br" && inCell) {
          cellTextParts.push(" ");
        }

        return;
      }

      if (tag === "div" && !gridFound && hasCssClass(cls, "yardconnect-vehicles-grid")) {
        gridFound = true;
        gridDepth = 1;

        return;
      }

      if (gridDepth > 0) {
        if (tag === "div") {
          gridDepth += 1;

          if (cardDepth === 0 && hasCssClass(cls, "yardconnect-vehicle-card")) {
            cardDepth = 1;
            cardImgDepth = 0;
            hiddenGalleryDepth = 0;
            cardStockAttr = null;
            cardIsNoGallery = false;
            cardDataFull = null;
            cardImgSrc = null;
            cardTitleParts = [];
            cardDetails = new Map<string, string>();

            return;
          }

          if (cardDepth > 0) {
            cardDepth += 1;

            if (cardImgDepth === 0 && hasCssClass(cls, "yardconnect-vehicle-card-img")) {
              cardImgDepth = 1;

              const stk = attribs["data-stock-number"]?.trim();

              if (stk) cardStockAttr = detachHtmlString(stk);

              if (hasCssClass(cls, "yc-no-gallery")) cardIsNoGallery = true;

              return;
            }

            if (cardImgDepth > 0) {
              cardImgDepth += 1;

              if (hiddenGalleryDepth === 0 && hasCssClass(cls, "hidden-gallery")) {
                hiddenGalleryDepth = 1;
              } else if (hiddenGalleryDepth > 0) {
                hiddenGalleryDepth += 1;
              }
            }
          }

          return;
        }

        if (cardDepth > 0) {
          if (cardImgDepth > 0 && hiddenGalleryDepth === 0) {
            const stk = attribs["data-stock-number"]?.trim();

            if (stk && cardStockAttr === null) {
              cardStockAttr = detachHtmlString(stk);
            }

            if (tag === "img") {
              if (hasCssClass(cls, "no-gallery")) cardIsNoGallery = true;

              const full = attribs["data-full"]?.trim();

              if (full && cardDataFull === null) cardDataFull = detachHtmlString(full);

              const src = attribs.src?.trim();

              if (src && cardImgSrc === null) cardImgSrc = detachHtmlString(src);
            }
          } else if (tag === "h3" && hasCssClass(cls, "yardconnect-card-title")) {
            inCardTitle = true;
            cardTitleParts = [];
          } else if (tag === "p" && hasCssClass(cls, "yardconnect-card-details")) {
            inCardDetail = true;
            inCardDetailLabel = false;
            cardDetailLabelParts = [];
            cardDetailValueParts = [];
          } else if (tag === "strong" && inCardDetail) {
            inCardDetailLabel = true;
          }
        }

        return;
      }

      if (tag === "div" && paginationDepth === 0 && hasCssClass(cls, "yardconnect-pagination")) {
        paginationDepth = 1;

        return;
      }

      if (paginationDepth > 0) {
        if (tag === "div") {
          paginationDepth += 1;

          return;
        }

        if (tag === "span" && (attribs["aria-current"] === "page" || hasCssClass(cls, "current"))) {
          inCurrentPageSpan = true;
          currentPageParts = [];

          return;
        }

        if (tag === "a" && attribs.href !== undefined) {
          const match = PAGE_LINK_RE.exec(attribs.href);

          if (match?.[1] && match[2]) {
            const pageNum = Number.parseInt(match[2], 10);

            if (Number.isSafeInteger(pageNum) && pageNum >= 1) {
              pageParamKey = detachHtmlString(match[1]);

              if (pageNum > maxPage) maxPage = pageNum;
            }
          }
        }
      }
    },

    onText(chunk) {
      if (tableDepth > 0) {
        if (inCell) cellTextParts.push(chunk);

        return;
      }

      if (gridDepth > 0) {
        if (inCardTitle) {
          cardTitleParts.push(chunk);
        } else if (inCardDetail) {
          if (inCardDetailLabel) cardDetailLabelParts.push(chunk);
          else cardDetailValueParts.push(chunk);
        }

        return;
      }

      if (paginationDepth > 0) {
        if (inCurrentPageSpan) currentPageParts.push(chunk);

        return;
      }

      if (outsideTextLen < 256) {
        const piece = chunk.slice(0, 256 - outsideTextLen);
        outsideTextParts.push(piece);
        outsideTextLen += piece.length;
      }
    },

    onCloseTag(tag, isImplied) {
      if (tableDepth > 0) {
        if (tableDepth === 1 && inCell && (tag === "th" || tag === "td")) {
          rowCells.push(detachHtmlString(normalizeSpace(cellTextParts.join(""))));
          inCell = false;
          isThumbCell = false;
          cellTextParts = [];

          return;
        }

        if (tableDepth === 1 && inTr && tag === "tr") {
          inTr = false;

          if (rowHasTh && !rowHasTd && headerNames === null) {
            headerNames = rowCells.map((h) => h.toLowerCase());
            colMap = mapTableHeaders(headerNames, options.label);
          } else if (rowHasTd && headerNames !== null && colMap !== null) {
            if (rowCells.length !== headerNames.length) {
              throw new Error(
                `${options.label} YardConnect table row ${tableRows.length} has ${rowCells.length} cells; expected ${headerNames.length}.`,
              );
            }

            const stockCol = getCell(rowCells, colMap.stock);
            const stockNumber = !rowHasNoImagePlaceholder ? (rowThumbStock ?? stockCol) : stockCol;

            const photoUrl = !rowHasNoImagePlaceholder
              ? (rowThumbDataFull ?? rowThumbImgSrc)
              : null;

            tableRows.push({
              index: tableRows.length,
              stockNumber,
              location: getCell(rowCells, colMap.location),
              make: getCell(rowCells, colMap.make),
              model: getCell(rowCells, colMap.model),
              year: parseYearText(getCell(rowCells, colMap.year)),
              color: getCell(rowCells, colMap.color),
              engine: getCell(rowCells, colMap.engine),
              transmission: getCell(rowCells, colMap.transmission),
              row: getCell(rowCells, colMap.row),
              availableDate: parseYardConnectDate(getCell(rowCells, colMap.dateSet)),
              photoUrl,
              hasNoImagePlaceholder: rowHasNoImagePlaceholder,
            });
          }

          return;
        }

        if (tag === "table") {
          tableDepth -= 1;

          if (tableDepth === 0) {
            tableClosed = !isImplied;
          }
        }

        return;
      }

      if (gridDepth > 0) {
        if (cardDepth > 0) {
          if (tag === "h3" && inCardTitle) {
            inCardTitle = false;

            return;
          }

          if (tag === "strong" && inCardDetailLabel) {
            inCardDetailLabel = false;

            return;
          }

          if (tag === "p" && inCardDetail) {
            inCardDetail = false;

            const detailLabel = normalizeUpper(
              cardDetailLabelParts.join("").replace(/:+\s*$/u, ""),
            );

            const detailVal = detachHtmlString(normalizeSpace(cardDetailValueParts.join("")));

            if (detailLabel.length > 0 && detailVal.length > 0) {
              cardDetails.set(detailLabel, detailVal);
            }

            return;
          }
        }

        if (tag === "div") {
          if (hiddenGalleryDepth > 0) {
            hiddenGalleryDepth -= 1;
          }

          if (cardImgDepth > 0) {
            cardImgDepth -= 1;
          }

          if (cardDepth > 0) {
            cardDepth -= 1;

            if (cardDepth === 0) {
              const stockNumber =
                cardStockAttr ??
                cardDetails.get("STOCK NUMBER") ??
                cardDetails.get("STOCK #") ??
                cardDetails.get("STOCK") ??
                null;

              const photoUrl = cardIsNoGallery ? null : (cardDataFull ?? cardImgSrc);

              gridCards.push({
                index: gridCards.length,
                stockNumber,
                title: detachHtmlString(normalizeSpace(cardTitleParts.join(""))),
                location: cardDetails.get("LOCATION") ?? null,
                color: cardDetails.get("COLOR") ?? null,
                engine: cardDetails.get("ENGINE") ?? null,
                transmission: cardDetails.get("TRANSMISSION") ?? cardDetails.get("TRANS") ?? null,
                row: cardDetails.get("YARD ROW") ?? cardDetails.get("ROW") ?? null,
                availableDate: parseYardConnectDate(
                  cardDetails.get("DATE SET") ?? cardDetails.get("DATE") ?? null,
                ),
                photoUrl,
                isNoGallery: cardIsNoGallery,
              });
            }
          }

          gridDepth -= 1;

          if (gridDepth === 0) {
            gridClosed = !isImplied;
          }
        }

        return;
      }

      if (paginationDepth > 0) {
        if (tag === "span" && inCurrentPageSpan) {
          inCurrentPageSpan = false;
          const numText = normalizeSpace(currentPageParts.join(""));

          if (/^\d+$/u.test(numText)) {
            const parsed = Number.parseInt(numText, 10);

            if (Number.isSafeInteger(parsed) && parsed >= 1) {
              currentPage = parsed;

              if (parsed > maxPage) maxPage = parsed;
            }
          }

          return;
        }

        if (tag === "div") {
          paginationDepth -= 1;
        }
      }
    },
  });

  if (!tableFound && gridCards.length === 0) {
    const notice = normalizeSpace(outsideTextParts.join(""));

    if (EMPTY_NOTICE_RE.test(notice)) {
      return { kind: "empty" };
    }

    throw new Error(
      `${options.label} admin-ajax response missing YardConnect table and grid (preview: "${notice.slice(0, 80)}").`,
    );
  }

  if (!tableFound || !tableClosed || headerNames === null) {
    throw new Error(`${options.label} YardConnect response table is missing or truncated.`);
  }

  if (gridFound && !gridClosed) {
    throw new Error(`${options.label} YardConnect response grid view is truncated.`);
  }

  return {
    kind: "populated",
    tableRows,
    gridCards,
    pageParamKey,
    currentPage,
    maxPage,
  };
}

interface ParsedTitleMakeModel {
  readonly year: number | null;
  readonly make: string | null;
  readonly model: string | null;
}

function splitTitleMakeModel(
  titleText: string,
  knownMakesSortedDesc: readonly string[],
): ParsedTitleMakeModel {
  const cleaned = normalizeSpace(titleText);
  const yearMatch = /^(\d{4})\s+(.*)$/u.exec(cleaned);
  const year = yearMatch?.[1] ? parseYearText(yearMatch[1]) : parseYearText(cleaned);
  const rest = yearMatch?.[2] ? normalizeSpace(yearMatch[2]) : "";

  if (rest.length === 0) {
    return { year, make: null, model: null };
  }

  const restUpper = rest.toUpperCase();

  for (const make of knownMakesSortedDesc) {
    const makeUpper = make.toUpperCase();

    if (restUpper === makeUpper) {
      return { year, make, model: null };
    }

    if (restUpper.startsWith(`${makeUpper} `)) {
      const model = normalizeSpace(rest.slice(make.length));

      return { year, make, model: model.length > 0 ? model : null };
    }
  }

  const sp = rest.indexOf(" ");

  if (sp < 0) return { year, make: rest, model: null };

  return {
    year,
    make: rest.slice(0, sp),
    model: normalizeSpace(rest.slice(sp + 1)) || null,
  };
}

function usableText(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = normalizeSpace(value);

  if (
    trimmed.length === 0 ||
    trimmed.length > 200 ||
    !/[A-Z0-9]/iu.test(trimmed) ||
    /^(?:unknown|unkown|unkpown|other|n\/?a|null|none|undefined|not\s+available|[-?]+)$/iu.test(
      trimmed,
    )
  ) {
    return null;
  }

  return trimmed;
}

function normalizeColor(raw: string | null): string | null {
  const clean = usableText(raw);

  if (clean === null) return null;

  return normalizeCanonicalColor(clean);
}

function tableTitleMatchesCard(tableRow: YardConnectTableRow, cardTitle: string): boolean {
  if (tableRow.year === null || tableRow.make === null || tableRow.model === null) return false;

  const expected = normalizeUpper(`${tableRow.year} ${tableRow.make} ${tableRow.model}`);

  return expected === normalizeUpper(cardTitle);
}

interface ResolvedGridCardFields {
  readonly year: number | null;
  readonly make: string | null;
  readonly model: string | null;
  readonly color: string | null;
  readonly engine: string | null;
  readonly transmission: string | null;
  readonly row: string | null;
  readonly availableDate: string | null;
  readonly photoUrl: string | null;
}

function resolveCardFromTable(
  card: YardConnectGridCard,
  pageNumber: number,
  pageSize: number,
  tableRows: readonly YardConnectTableRow[],
  tableByStock: ReadonlyMap<string, YardConnectTableRow>,
  knownMakesSortedDesc: readonly string[],
): ResolvedGridCardFields {
  const stockMatch =
    card.stockNumber !== null ? tableByStock.get(normalizeUpper(card.stockNumber)) : undefined;

  const offsetIndex = (pageNumber - 1) * pageSize + card.index;
  const positional = tableRows[offsetIndex];

  const hint =
    stockMatch ??
    (positional !== undefined && tableTitleMatchesCard(positional, card.title)
      ? positional
      : tableRows.find((r) => tableTitleMatchesCard(r, card.title)));

  if (hint !== undefined) {
    return {
      year: hint.year,
      make: hint.make,
      model: hint.model,
      color: card.color ?? hint.color,
      engine: card.engine ?? hint.engine,
      transmission: card.transmission ?? hint.transmission,
      row: card.row ?? hint.row,
      availableDate: card.availableDate ?? hint.availableDate,
      photoUrl: card.photoUrl ?? hint.photoUrl,
    };
  }

  const parsedTitle = splitTitleMakeModel(card.title, knownMakesSortedDesc);

  return {
    year: parsedTitle.year,
    make: parsedTitle.make,
    model: parsedTitle.model,
    color: card.color,
    engine: card.engine,
    transmission: card.transmission,
    row: card.row,
    availableDate: card.availableDate,
    photoUrl: card.photoUrl,
  };
}

function buildYardDefinition(
  source: IngestionSource,
  yard: YardConnectProYardConfig,
): YardDefinition {
  return {
    code: yard.code,
    name: yard.name,
    operator: yard.operator,
    address: yard.address,
    city: yard.city,
    state: yard.state,
    stateName: yard.stateName,
    postalCode: yard.postalCode,
    lat: yard.lat,
    lng: yard.lng,
    websiteUrl: yard.websiteUrl,
    phone: yard.phone,
    email: yard.email,
    service: YardService.resolve(source, yard.code),
    initialMinimumCount: yard.initialMinimumCount,
  };
}

function assertLocationProvenance(
  label: string,
  yard: YardConnectProYardConfig,
  actualLocation: string | null,
  kind: "table row" | "grid card",
  index: number,
): void {
  const expected = yard.tableLocationLabel?.trim();

  if (!expected) return;

  if (actualLocation === null || normalizeUpper(actualLocation) !== normalizeUpper(expected)) {
    throw new Error(
      `${label} yard "${yard.code}" ${kind} ${index} reported location "${actualLocation ?? ""}" instead of "${expected}"; refusing cross-yard misattribution.`,
    );
  }
}

export function createYardConnectProSource(
  config: YardConnectProConfig,
): SourceDefinition<YardConnectProRow, YardConnectProState> {
  if (config.yards.length === 0) {
    throw new Error(`${config.label} YardConnect Pro config must declare at least one yard.`);
  }

  const searchUrl = `${config.origin}${config.searchPath}`;
  const bootstrapKey = `${config.source}:bootstrap`;
  const yards = config.yards.map((yard) => buildYardDefinition(config.source, yard));
  const yardConfigByCode = new Map(config.yards.map((yard) => [yard.code, yard]));

  const buildAjaxPageRequest = (input: {
    readonly ajaxUrl: string;
    readonly nonce: string;
    readonly yard: YardConnectProYardConfig;
    readonly pageNumber: number;
    readonly pageParamKey: string | null;
  }): PageRequest => {
    const params = new URLSearchParams();
    params.set("action", "yardconnect_search_vehicles");
    params.set("nonce", input.nonce);

    if (config.locationParam !== undefined && input.yard.locationParamValue !== undefined) {
      params.set(config.locationParam, input.yard.locationParamValue);
    }

    params.set("make", "all");
    params.set("model", "all");
    params.set("view", "grid");

    if (input.pageNumber > 1) {
      if (input.pageParamKey === null) {
        throw new Error(
          `${config.label} cannot request page ${input.pageNumber} without pagination key.`,
        );
      }

      params.set(input.pageParamKey, String(input.pageNumber));
    }

    return {
      key: `${config.source}:yard:${input.yard.code}:page:${input.pageNumber}`,
      kind: "listing",
      url: input.ajaxUrl,
      method: "POST",
      contentType: "application/x-www-form-urlencoded",
      body: params.toString(),
      expectedMime: "text/html",
      streamBody: true,
      followRedirects: false,
      retryableStatuses: [500, 502, 503, 504],
      deferrableStatuses: [403, 500, 502, 503, 504],
      extraHeaders: {
        Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        "X-Requested-With": "XMLHttpRequest",
        Referer: searchUrl,
      },
      yardCode: input.yard.code,
    };
  };

  return {
    source: config.source,
    identityMode: "vin-or-yard-id",
    yards: { kind: "static", yards },
    site: {
      baseUrl: config.origin,
      platform: "yardconnect-pro",
      transport: "http",
      userAgentProfile: config.userAgentProfile ?? "bot-compatible",
      limits: {
        requestTimeoutMs: documentedOverride(
          45_000,
          "WordPress admin-ajax.php renders the full unpaginated HTML table before streaming.",
        ),
        maxBodyBytes: documentedOverride(
          8 * 1024 * 1024,
          "YardConnect Pro embeds the full unpaginated table with SVG photo thumbnails in every AJAX response.",
        ),
      },
    },
    start: () => ({
      pages: [
        {
          key: bootstrapKey,
          kind: "directory",
          url: searchUrl,
          expectedMime: "text/html",
          followRedirects: false,
          retryableStatuses: [500, 502, 503, 504],
          deferrableStatuses: [403, 500, 502, 503, 504],
          extraHeaders: {
            Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
          },
        },
      ],
      initialState: {
        ajaxUrl: null,
        nonce: null,
        knownMakes: [],
        pageParamKey: null,
        pageSizeByYard: {},
      },
    }),
    async read(page, body, ctx) {
      if (page.key === bootstrapKey) {
        const bootstrap = parseYardConnectBootstrap(body.body, config);

        const next = config.yards.map((yard) =>
          buildAjaxPageRequest({
            ajaxUrl: bootstrap.ajaxUrl,
            nonce: bootstrap.nonce,
            yard,
            pageNumber: 1,
            pageParamKey: null,
          }),
        );

        return {
          next,
          state: {
            ajaxUrl: bootstrap.ajaxUrl,
            nonce: bootstrap.nonce,
            knownMakes: bootstrap.knownMakes,
            pageParamKey: null,
            pageSizeByYard: {},
          },
        };
      }

      const keyMatch = PAGE_KEY_RE.exec(page.key);
      const yardCode = page.yardCode ?? keyMatch?.[1];

      const pageNumber =
        keyMatch?.[2] !== undefined ? Number.parseInt(keyMatch[2], 10) : Number.NaN;

      if (yardCode === undefined || !Number.isSafeInteger(pageNumber) || pageNumber < 1) {
        throw new Error(`${config.label} received invalid listing page key "${page.key}".`);
      }

      const yard = yardConfigByCode.get(yardCode);

      if (yard === undefined) {
        throw new Error(`${config.label} received unknown yardCode "${yardCode}".`);
      }

      const { ajaxUrl, nonce } = ctx.state;

      if (ajaxUrl === null || nonce === null) {
        throw new Error(`${config.label} missing bootstrap ajaxUrl or nonce.`);
      }

      const parsed = await parseYardConnectAjaxResponse(body, { label: config.label });

      if (parsed.kind === "empty") {
        if (pageNumber > 1) {
          throw new Error(
            `${config.label} yard "${yard.code}" page ${pageNumber} unexpectedly returned empty.`,
          );
        }

        return {
          cars: [],
          claimedTotal: { scope: "yard", count: 0 },
          empty: { kind: "confirmed-empty" },
          state: ctx.state,
        };
      }

      if (parsed.currentPage !== null && parsed.currentPage !== pageNumber) {
        throw new Error(
          `${config.label} yard "${yard.code}" requested page ${pageNumber} but pagination rendered page ${parsed.currentPage}.`,
        );
      }

      for (const row of parsed.tableRows) {
        assertLocationProvenance(config.label, yard, row.location, "table row", row.index);
      }

      for (const card of parsed.gridCards) {
        assertLocationProvenance(config.label, yard, card.location, "grid card", card.index);
      }

      const makesSet = new Set<string>(ctx.state.knownMakes);

      for (const row of parsed.tableRows) {
        if (row.make !== null) makesSet.add(row.make);
      }

      const knownMakesSortedDesc = [...makesSet].sort((a, b) => b.length - a.length);
      const tableByStock = new Map<string, YardConnectTableRow>();

      for (const row of parsed.tableRows) {
        if (row.stockNumber !== null) {
          const stockKey = normalizeUpper(row.stockNumber);

          if (!tableByStock.has(stockKey)) tableByStock.set(stockKey, row);
        }
      }

      const cars: RawRowObservation<YardConnectProRow>[] = [];
      const rejected: RejectedRowObservation[] = [];

      const pushObservation = (row: YardConnectProRow, rawPhotoUrl: string | null) => {
        const delivery = resolvePhotoDelivery(rawPhotoUrl, config.photoPolicy);

        cars.push({
          yardCode: yard.code,
          identityKey: row.stockNumber,
          row: {
            ...row,
            imageUrl: delivery.imageUrl,
          },
          photoMirror: delivery.photoMirror,
        });
      };

      const emitGridCards = (
        activePage: number,
        activePageSize: number,
        skipStocks?: ReadonlySet<string>,
      ) => {
        for (const card of parsed.gridCards) {
          const resolved = resolveCardFromTable(
            card,
            activePage,
            activePageSize,
            parsed.tableRows,
            tableByStock,
            knownMakesSortedDesc,
          );

          if (card.stockNumber === null) {
            rejected.push({
              yardCode: yard.code,
              vin: null,
              reason: "Missing data-stock-number on YardConnect Pro vehicle card.",
              context: {
                stockNumber: null,
                partialVin: null,
                year: resolved.year,
                make: resolved.make,
                model: resolved.model,
              },
            });
            continue;
          }

          if (skipStocks !== undefined && skipStocks.has(normalizeUpper(card.stockNumber))) {
            continue;
          }

          pushObservation(
            {
              stockNumber: card.stockNumber,
              year: resolved.year,
              make: resolved.make,
              model: resolved.model,
              color: resolved.color,
              engine: resolved.engine,
              transmission: resolved.transmission,
              row: resolved.row,
              availableDate: resolved.availableDate,
              imageUrl: null,
            },
            resolved.photoUrl,
          );
        }
      };

      if (pageNumber === 1) {
        const emittedTableStocks = new Set<string>();
        const missingStockIndices: number[] = [];

        for (const row of parsed.tableRows) {
          if (row.stockNumber !== null) {
            emittedTableStocks.add(normalizeUpper(row.stockNumber));
            pushObservation(
              {
                stockNumber: row.stockNumber,
                year: row.year,
                make: row.make,
                model: row.model,
                color: row.color,
                engine: row.engine,
                transmission: row.transmission,
                row: row.row,
                availableDate: row.availableDate,
                imageUrl: null,
              },
              row.photoUrl,
            );
          } else {
            missingStockIndices.push(row.index);
          }
        }

        const pageSize = parsed.gridCards.length;

        if (missingStockIndices.length > 0 && pageSize === 0) {
          throw new Error(
            `${config.label} yard "${yard.code}" has ${missingStockIndices.length} table rows without data-stock-number and 0 grid cards.`,
          );
        }

        emitGridCards(1, pageSize > 0 ? pageSize : 20, emittedTableStocks);

        const nextPages: PageRequest[] = [];
        const pageParamKey = parsed.pageParamKey ?? ctx.state.pageParamKey;

        if (missingStockIndices.length > 0 && parsed.maxPage > 1) {
          if (pageParamKey === null) {
            throw new Error(
              `${config.label} yard "${yard.code}" has ${parsed.maxPage} pages but no pagination query parameter.`,
            );
          }

          const neededPages = new Set<number>();

          for (const rowIndex of missingStockIndices) {
            const targetPage = Math.floor(rowIndex / pageSize) + 1;

            if (targetPage >= 2 && targetPage <= parsed.maxPage) {
              neededPages.add(targetPage);
            }
          }

          for (const targetPage of [...neededPages].sort((a, b) => a - b)) {
            nextPages.push(
              buildAjaxPageRequest({
                ajaxUrl,
                nonce,
                yard,
                pageNumber: targetPage,
                pageParamKey,
              }),
            );
          }
        }

        return {
          cars,
          rejected: rejected.length > 0 ? rejected : undefined,
          next: nextPages.length > 0 ? nextPages : undefined,
          claimedTotal: { scope: "yard", count: parsed.tableRows.length },
          empty: parsed.tableRows.length === 0 ? { kind: "confirmed-empty" } : undefined,
          state: {
            ...ctx.state,
            pageParamKey,
            pageSizeByYard: {
              ...ctx.state.pageSizeByYard,
              [yard.code]: pageSize > 0 ? pageSize : 20,
            },
          },
        };
      }

      if (parsed.gridCards.length === 0) {
        throw new Error(
          `${config.label} yard "${yard.code}" page ${pageNumber} returned 0 grid cards.`,
        );
      }

      const pageSize = ctx.state.pageSizeByYard[yard.code] ?? 20;
      emitGridCards(pageNumber, pageSize);

      return {
        cars,
        rejected: rejected.length > 0 ? rejected : undefined,
        state: ctx.state,
      };
    },
    toVehicle(row, yard) {
      const stockNumber = usableText(row.stockNumber);
      const year = row.year;
      const rawMake = usableText(row.make);
      const canonicalMake = rawMake !== null ? normalizeCanonicalMake(rawMake) : "";
      const model = usableText(row.model);
      const maxYear = new Date().getUTCFullYear() + 1;

      if (stockNumber === null) {
        return VehicleResult.rejected("Missing YardConnect Pro stock number.", undefined, {
          stockNumber: null,
          partialVin: null,
          year,
          make: rawMake,
          model,
        });
      }

      if (
        year === null ||
        !Number.isInteger(year) ||
        year < 1886 ||
        year > maxYear ||
        canonicalMake.length === 0 ||
        model === null
      ) {
        return VehicleResult.rejected("Invalid YMM.", undefined, {
          stockNumber,
          partialVin: null,
          year,
          make: rawMake,
          model,
        });
      }

      const yardConfig = yardConfigByCode.get(yard.code);

      return VehicleResult.accepted({
        source: config.source,
        // YardConnect Pro exposes stock numbers only (never VINs). Leaving vin
        // empty forces vin-or-yard-id to mint ~nv1: keys even for pre-1981 cars
        // whose 12-digit stock numbers would otherwise match pre-1981 VIN length.
        vin: "",
        year,
        make: canonicalMake,
        model,
        sourceMake: rawMake,
        sourceModel: model,
        color: normalizeColor(row.color),
        stockNumber,
        imageUrl: row.imageUrl,
        availableDate: row.availableDate,
        locationCode: yard.code,
        locationName: yard.name,
        locationCity: yard.city,
        state: yard.stateName,
        stateAbbr: yard.state,
        lat: yard.lat ?? yardConfig?.lat ?? 0,
        lng: yard.lng ?? yardConfig?.lng ?? 0,
        section: null,
        row: usableText(row.row),
        space: null,
        detailsUrl: null,
        partsUrl: config.partsUrl ?? null,
        pricesUrl: config.pricesUrl ?? null,
        engine: usableText(row.engine),
        trim: null,
        transmission: usableText(row.transmission),
      });
    },
  };
}
