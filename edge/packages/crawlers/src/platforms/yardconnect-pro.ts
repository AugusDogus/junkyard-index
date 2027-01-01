import {
  Schema,
  VehicleResult,
  detachHtmlString,
  documentedOverride,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  parseHtmlStream,
  readSelectOptions,
  type IngestionSource,
  type PageBody,
  type PageRequest,
  type RawRowObservation,
  type RejectedRowObservation,
  type SourceDefinition,
  type UserAgentProfile,
} from "../engine/public.ts";
import { assertCompleteHtmlDocument, decodeHtmlEntities, plainHtmlText } from "./html-scrape.ts";
import {
  extractRawScripts,
  htmlPageRequest,
  optionalCleanText,
  parseCalendarDate,
  parseUsSlashDate,
  readTagAttribute,
  yardDefinition,
  type YardConfig,
} from "./html-table.ts";

export interface YardConnectProYardConfig extends Omit<YardConfig, "source"> {
  /** Form parameter value sent for this yard (e.g. "South", "Lincoln", "Flagstaff"). */
  readonly locationParamValue?: string | undefined;
  /** Expected Location column/card label for cross-yard provenance checks (e.g. "Omaha South"). */
  readonly tableLocationLabel?: string | undefined;
}

export interface YardConnectProConfig {
  readonly source: IngestionSource;
  readonly label: string;
  readonly origin: string;
  /** Use each yard's inventory website when the form pins a hidden location. */
  readonly searchPath: `/${string}` | "yard-website";
  readonly locationParam?: string | undefined;
  readonly locationSelectName?: string | undefined;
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

type YardConnectPendingYard = {
  readonly tableFingerprint: string;
  readonly pageSize: number;
  readonly remainingPages: readonly number[];
  readonly resolvedStocksByIndex: Readonly<Record<string, string | null>>;
};

export type YardConnectProState = {
  readonly ajaxUrl: string | null;
  readonly nonce: string | null;
  readonly pageParamKey: string | null;
  readonly pendingByYard: Readonly<Record<string, YardConnectPendingYard>>;
};

interface YardConnectTableRow {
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

interface YardConnectGridCard {
  readonly index: number;
  readonly stockNumber: string | null;
  readonly title: string;
  readonly location: string | null;
  readonly row: string | null;
}

type YardConnectAjaxPage =
  | { readonly kind: "empty" }
  | {
      readonly kind: "populated";
      readonly tableRows: readonly YardConnectTableRow[];
      readonly gridCards: readonly YardConnectGridCard[];
      readonly hasPagination: boolean;
      readonly pageParamKey: string | null;
      readonly currentPage: number | null;
      readonly maxPage: number;
    };

const decodeYardConnectPublic = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ ajax_url: Schema.NonEmptyString, nonce: Schema.NonEmptyString }),
  ),
);

const decodeRailsPayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      _rails: Schema.Struct({
        message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
        pur: Schema.Literals(["blob_id", "variation"]),
      }),
    }),
  ),
);

const NONCE_RE = /^[a-f0-9]{1,128}$/iu;
const EMPTY_NOTICE_RE = /^no\s+vehicles?\s+found\.?$/iu;
const PAGE_LINK_RE = /(paged_[a-zA-Z0-9_-]+)=(\d+)/u;
const PAGE_KEY_RE = /^[^:]+:yard:([^:]+):page:(\d+)$/u;
const EXTRA_UNKNOWN_RE = /^(?:unkown|unkpown|not\s+available)$/iu;
const RETRYABLE_5XX = [500, 502, 503, 504] as const;
const DEFERRABLE_STATUSES = [403, 500, 502, 503, 504] as const;

const normalizeSpace = (raw: string): string => raw.replace(/\s+/gu, " ").trim();
const normalizeUpper = (raw: string): string => normalizeSpace(raw).toUpperCase();

const hasCssClass = (cls: string | undefined, target: string): boolean =>
  cls !== undefined && cls.length > 0 && cls.split(/\s+/u).includes(target);

function parseYearText(raw: string | null): number | null {
  if (raw === null || !/^\d{4}$/u.test(raw.trim())) return null;
  const year = Number.parseInt(raw.trim(), 10);

  return year >= 1886 && year <= 2100 ? year : null;
}

export function parseYardConnectDate(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = normalizeSpace(raw);

  if (trimmed.length === 0) return null;

  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/u.exec(trimmed);

  if (iso?.[1] && iso[2] && iso[3]) {
    const year = Number.parseInt(iso[1], 10);

    return year >= 1900
      ? parseCalendarDate(year, Number.parseInt(iso[2], 10), Number.parseInt(iso[3], 10))
      : null;
  }

  return parseUsSlashDate(trimmed.replaceAll("-", "/"), {
    allowSingleDigit: true,
    twoDigitCutoff: 80,
  });
}

function decodeRailsSegment(signed: string): string | null {
  if (!/^[A-Za-z0-9_+=-]+--[a-f0-9]{40,128}$/u.test(signed)) return null;
  const head = signed.split("--")[0];

  if (head === undefined) return null;
  const b64 = head.replaceAll("-", "+").replaceAll("_", "/");

  try {
    return decodeRailsPayload(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)))._rails.pur;
  } catch {
    return null;
  }
}

/** Validates an expiring YardSmart ActiveStorage signed redirect URL for R2 photo mirroring. */
export function validateYardSmartActiveStorageUrl(raw: string | null): string | null {
  const parsed = raw !== null ? URL.parse(raw.trim()) : null;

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

  const repr =
    /^\/rails\/active_storage\/representations\/redirect\/([^/]+)\/([^/]+)\/[^/]+$/u.exec(
      parsed.pathname,
    );

  if (repr?.[1] !== undefined && repr[2] !== undefined) {
    return decodeRailsSegment(repr[1]) === "blob_id" && decodeRailsSegment(repr[2]) === "variation"
      ? parsed.href
      : null;
  }

  const blob = /^\/rails\/active_storage\/blobs\/redirect\/([^/]+)\/[^/]+$/u.exec(parsed.pathname);

  return blob?.[1] !== undefined && decodeRailsSegment(blob[1]) === "blob_id" ? parsed.href : null;
}

function extractBalancedJsonObject(source: string, startIndex: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIndex; i < source.length; i += 1) {
    const ch = source[i];

    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }

    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}" && --depth === 0) return source.slice(startIndex, i + 1);
  }

  return null;
}

function extractYardConnectPublicPayload(html: string, label: string) {
  let rawJson: string | null = null;

  for (const scriptBody of extractRawScripts(html)) {
    const assignMatch = /\byardconnectPublic\s*=\s*\{/u.exec(scriptBody);

    if (assignMatch === null) continue;

    rawJson = extractBalancedJsonObject(scriptBody, assignMatch.index + assignMatch[0].length - 1);

    if (rawJson !== null) break;
  }

  if (rawJson === null) {
    throw new Error(`${label} search page is missing yardconnectPublic bootstrap payload.`);
  }

  let parsed: { readonly ajax_url: string; readonly nonce: string };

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

function validateLocationDropdownParity(
  html: string,
  selectName: string,
  config: YardConnectProConfig,
): void {
  const escaped = selectName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

  const match = new RegExp(
    `<select\\b[^>]*\\bname\\s*=\\s*["']?${escaped}["']?[^>]*>([\\s\\S]*?)<\\/select\\s*>`,
    "iu",
  ).exec(html);

  if (match?.[1] === undefined) {
    throw new Error(
      `${config.label} search page is missing complete <select name="${selectName}">.`,
    );
  }

  const configuredByParam = new Map<string, YardConnectProYardConfig>();

  for (const yard of config.yards) {
    const paramValue = yard.locationParamValue?.trim() ?? "";

    if (paramValue.length === 0) {
      throw new Error(
        `${config.label} yard "${yard.code}" is missing locationParamValue for select "${selectName}".`,
      );
    }

    configuredByParam.set(normalizeUpper(paramValue), yard);
  }

  const seen = new Set<string>();

  for (const opt of match[1].matchAll(
    /<option\b[^>]*\bvalue\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/option\s*>/giu,
  )) {
    const value = normalizeSpace(decodeHtmlEntities(opt[1] ?? ""));

    if (value.length === 0 || /^(?:all$|select\b)/iu.test(value)) continue;

    const key = normalizeUpper(value);

    if (!configuredByParam.has(key)) {
      throw new Error(
        `${config.label} location dropdown returned unconfigured location "${value}" ("${plainHtmlText(opt[2] ?? "") || value}").`,
      );
    }

    seen.add(key);
  }

  for (const [key, yard] of configuredByParam) {
    if (!seen.has(key)) {
      throw new Error(
        `${config.label} configured yard "${yard.code}" (param "${yard.locationParamValue ?? ""}") disappeared from location dropdown.`,
      );
    }
  }
}

export function parseYardConnectBootstrap(
  html: string,
  config: YardConnectProConfig,
  yard?: YardConnectProYardConfig,
) {
  const document = assertCompleteHtmlDocument(html, config.label);

  if (config.searchPath === "yard-website") {
    const inputs = [...document.matchAll(/<input\b[^>]*>/giu)].filter(
      ([tag]) => readTagAttribute(tag, "name") === config.locationParam,
    );

    const field = inputs[0]?.[0] ?? "";

    const matches =
      Boolean(yard?.locationParamValue) &&
      inputs.length === 1 &&
      readTagAttribute(field, "type") === "hidden" &&
      readTagAttribute(field, "value") === yard?.locationParamValue;

    if (matches === false) {
      throw new Error(
        `${config.label} yard "${yard?.code ?? "unknown"}" has a missing or mismatched hidden location.`,
      );
    }
  }

  if (config.locationParam === undefined) {
    for (const [tag] of document.matchAll(/<(?:input|select)\b[^>]*>/giu)) {
      const name = readTagAttribute(tag, "name")?.toLowerCase();

      if (name === "lot" || name === "location") {
        throw new Error(
          `${config.label} single-yard search unexpectedly requires a location. Check the yard configuration before publishing.`,
        );
      }
    }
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

  const makeCount = makeSelect.options.filter(
    (option) => !/^(?:all$|select\b)/iu.test(option),
  ).length;

  const minMakes = config.minMakeOptions ?? 5;

  if (makeCount < minMakes) {
    throw new Error(
      `${config.label} make dropdown returned ${makeCount} makes; expected at least ${minMakes}.`,
    );
  }

  if (config.locationSelectName !== undefined) {
    validateLocationDropdownParity(html, config.locationSelectName, config);
  }

  return { ajaxUrl: parsedAjax.href, nonce: payload.nonce };
}

function mapTableHeaders(headers: readonly string[], label: string) {
  const find = (re: RegExp): number => headers.findIndex((h) => re.test(h));

  const map = {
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
  };

  if (map.make < 0 || map.model < 0 || map.year < 0) {
    throw new Error(
      `${label} YardConnect table is missing required Make/Model/Year headers; got [${headers.join(", ")}].`,
    );
  }

  return map;
}

const cellValue = (cells: readonly string[], idx: number): string | null =>
  idx >= 0 && (cells[idx]?.length ?? 0) > 0 ? (cells[idx] ?? null) : null;

interface YardConnectListingOptions {
  readonly label: string;
  readonly singleYard?: boolean;
}

function createTableParser({ label, singleYard }: YardConnectListingOptions) {
  let found = false;
  let closed = false;
  let depth = 0;
  let headerNames: string[] | null = null;
  let colMap: ReturnType<typeof mapTableHeaders> | null = null;
  const rows: YardConnectTableRow[] = [];

  let row: {
    hasTh: boolean;
    hasTd: boolean;
    cellIdx: number;
    inCell: boolean;
    isThumb: boolean;
    text: string[];
    cells: string[];
    stock: string | null;
    full: string | null;
    src: string | null;
    noImg: boolean;
  } | null = null;

  return {
    isActive: () => depth > 0,
    wasFound: () => found,
    onOpenTag(tag: string, attribs: Readonly<Record<string, string>>) {
      const cls = attribs.class;

      if (depth === 0) {
        if (tag === "table" && !found && hasCssClass(cls, "yardconnect-vehicles-table")) {
          found = true;
          depth = 1;
        }

        return;
      }

      if (tag === "table") {
        depth += 1;

        return;
      }

      if (depth !== 1) return;

      if (tag === "tr") {
        row = {
          hasTh: false,
          hasTd: false,
          cellIdx: -1,
          inCell: false,
          isThumb: false,
          text: [],
          cells: [],
          stock: null,
          full: null,
          src: null,
          noImg: false,
        };

        return;
      }

      if (row === null) return;

      if (tag === "th" || tag === "td") {
        if (tag === "th") row.hasTh = true;
        else row.hasTd = true;
        row.cellIdx += 1;
        row.inCell = true;
        row.text = [];
        row.isThumb =
          tag === "td" &&
          (hasCssClass(cls, "thumbnail") ||
            row.cellIdx === (colMap !== null && colMap.image >= 0 ? colMap.image : 0));

        return;
      }

      if (row.inCell && row.isThumb) {
        if (hasCssClass(cls, "yardconnect-no-image-placeholder")) row.noImg = true;
        const stk = attribs["data-stock-number"]?.trim();

        if (stk && row.stock === null) row.stock = detachHtmlString(stk);
        const full = attribs["data-full"]?.trim();

        if (full && row.full === null) row.full = detachHtmlString(full);

        if (tag === "img" && attribs.src?.trim() && row.src === null) {
          row.src = detachHtmlString(attribs.src.trim());
        }
      } else if (tag === "br" && row.inCell) {
        row.text.push(" ");
      }
    },
    onText(chunk: string) {
      if (row?.inCell) row.text.push(chunk);
    },
    onCloseTag(tag: string, isImplied: boolean) {
      if (depth === 1 && row !== null) {
        if (row.inCell && (tag === "th" || tag === "td")) {
          row.cells.push(detachHtmlString(normalizeSpace(row.text.join(""))));
          row.inCell = false;
          row.isThumb = false;

          return;
        }

        if (tag === "tr") {
          if (row.hasTh && !row.hasTd && headerNames === null) {
            headerNames = row.cells.map((h) => h.toLowerCase());
            colMap = mapTableHeaders(headerNames, label);

            if (singleYard && colMap.location >= 0) {
              throw new Error(
                `${label} single-yard table has a location column. Check the yard configuration before publishing.`,
              );
            }
          } else if (row.hasTd && headerNames !== null && colMap !== null) {
            if (row.cells.length !== headerNames.length) {
              throw new Error(
                `${label} YardConnect table row ${rows.length} has ${row.cells.length} cells; expected ${headerNames.length}.`,
              );
            }

            rows.push({
              index: rows.length,
              stockNumber: !row.noImg ? row.stock : null,
              location: cellValue(row.cells, colMap.location),
              make: cellValue(row.cells, colMap.make),
              model: cellValue(row.cells, colMap.model),
              year: parseYearText(cellValue(row.cells, colMap.year)),
              color: cellValue(row.cells, colMap.color),
              engine: cellValue(row.cells, colMap.engine),
              transmission: cellValue(row.cells, colMap.transmission),
              row: cellValue(row.cells, colMap.row),
              availableDate: parseYardConnectDate(cellValue(row.cells, colMap.dateSet)),
              photoUrl: !row.noImg ? (row.full ?? row.src) : null,
              hasNoImagePlaceholder: row.noImg,
            });
          }

          row = null;

          return;
        }
      }

      if (tag === "table" && --depth === 0) closed = !isImplied;
    },
    finish(): readonly YardConnectTableRow[] {
      if (!found || !closed || headerNames === null) {
        throw new Error(`${label} YardConnect response table is missing or truncated.`);
      }

      return rows;
    },
  };
}

function createGridCardParser({ label, singleYard }: YardConnectListingOptions) {
  let found = false;
  let closed = false;
  let gridDepth = 0;
  let cardDepth = 0;
  let cardImgDepth = 0;
  let hiddenDepth = 0;
  let inTitle = false;
  let inDetail = false;
  let inLabel = false;
  let stockAttr: string | null = null;
  let titleParts: string[] = [];
  let labelParts: string[] = [];
  let valueParts: string[] = [];
  let details = new Map<string, string>();
  const cards: YardConnectGridCard[] = [];

  return {
    isActive: () => gridDepth > 0,
    wasFound: () => found,
    onOpenTag(tag: string, attribs: Readonly<Record<string, string>>) {
      const cls = attribs.class;

      if (gridDepth === 0) {
        if (tag === "div" && !found && hasCssClass(cls, "yardconnect-vehicles-grid")) {
          found = true;
          gridDepth = 1;
        }

        return;
      }

      if (tag === "div") {
        gridDepth += 1;

        if (cardDepth === 0 && hasCssClass(cls, "yardconnect-vehicle-card")) {
          cardDepth = 1;
          cardImgDepth = 0;
          hiddenDepth = 0;
          stockAttr = null;
          titleParts = [];
          details = new Map();

          return;
        }

        if (cardDepth > 0) {
          cardDepth += 1;

          if (cardImgDepth === 0 && hasCssClass(cls, "yardconnect-vehicle-card-img")) {
            cardImgDepth = 1;
            const stk = attribs["data-stock-number"]?.trim();

            if (stk) stockAttr = detachHtmlString(stk);
          } else if (cardImgDepth > 0) {
            cardImgDepth += 1;

            if (hiddenDepth === 0 && hasCssClass(cls, "hidden-gallery")) hiddenDepth = 1;
            else if (hiddenDepth > 0) hiddenDepth += 1;
          }
        }

        return;
      }

      if (cardDepth === 0) return;

      if (cardImgDepth > 0 && hiddenDepth === 0) {
        const stk = attribs["data-stock-number"]?.trim();

        if (stk && stockAttr === null) stockAttr = detachHtmlString(stk);
      } else if (tag === "h3" && hasCssClass(cls, "yardconnect-card-title")) {
        inTitle = true;
        titleParts = [];
      } else if (tag === "p" && hasCssClass(cls, "yardconnect-card-details")) {
        inDetail = true;
        inLabel = false;
        labelParts = [];
        valueParts = [];
      } else if (tag === "strong" && inDetail) {
        inLabel = true;
      }
    },
    onText(chunk: string) {
      if (inTitle) titleParts.push(chunk);
      else if (inDetail) (inLabel ? labelParts : valueParts).push(chunk);
    },
    onCloseTag(tag: string, isImplied: boolean) {
      if (cardDepth > 0) {
        if (tag === "h3" && inTitle) {
          inTitle = false;

          return;
        }

        if (tag === "strong" && inLabel) {
          inLabel = false;

          return;
        }

        if (tag === "p" && inDetail) {
          inDetail = false;
          const key = normalizeUpper(labelParts.join("").replace(/:+\s*$/u, ""));
          const val = detachHtmlString(normalizeSpace(valueParts.join("")));

          if (singleYard && key === "LOCATION") {
            throw new Error(
              `${label} single-yard card has a location label. Check the yard configuration before publishing.`,
            );
          }

          if (key.length > 0 && val.length > 0) details.set(key, val);

          return;
        }
      }

      if (tag !== "div") return;

      if (hiddenDepth > 0) hiddenDepth -= 1;

      if (cardImgDepth > 0) cardImgDepth -= 1;

      if (cardDepth > 0 && --cardDepth === 0) {
        cards.push({
          index: cards.length,
          stockNumber: stockAttr,
          title: detachHtmlString(normalizeSpace(titleParts.join(""))),
          location: details.get("LOCATION") ?? null,
          row: details.get("YARD ROW") ?? details.get("ROW") ?? null,
        });
      }

      if (--gridDepth === 0) closed = !isImplied;
    },
    finish(): readonly YardConnectGridCard[] {
      if (found && !closed)
        throw new Error(`${label} YardConnect response grid view is truncated.`);

      return cards;
    },
  };
}

function createPaginationParser() {
  let found = false;
  let depth = 0;
  let inCurrent = false;
  let currentParts: string[] = [];
  let pageParamKey: string | null = null;
  let currentPage: number | null = null;
  let maxPage = 1;

  return {
    isActive: () => depth > 0,
    onOpenTag(tag: string, attribs: Readonly<Record<string, string>>) {
      const cls = attribs.class;

      if (depth === 0) {
        if (tag === "div" && hasCssClass(cls, "yardconnect-pagination")) {
          found = true;
          depth = 1;
        }

        return;
      }

      if (tag === "div") {
        depth += 1;
      } else if (
        tag === "span" &&
        (attribs["aria-current"] === "page" || hasCssClass(cls, "current"))
      ) {
        inCurrent = true;
        currentParts = [];
      } else if (tag === "a" && attribs.href !== undefined) {
        const match = PAGE_LINK_RE.exec(attribs.href);
        const pageNum = match?.[2] ? Number.parseInt(match[2], 10) : 0;

        if (match?.[1] && Number.isSafeInteger(pageNum) && pageNum >= 1) {
          pageParamKey = detachHtmlString(match[1]);

          if (pageNum > maxPage) maxPage = pageNum;
        }
      }
    },
    onText(chunk: string) {
      if (inCurrent) currentParts.push(chunk);
    },
    onCloseTag(tag: string) {
      if (tag === "span" && inCurrent) {
        inCurrent = false;
        const text = normalizeSpace(currentParts.join(""));

        if (/^\d+$/u.test(text)) {
          const parsed = Number.parseInt(text, 10);

          if (Number.isSafeInteger(parsed) && parsed >= 1) {
            currentPage = parsed;

            if (parsed > maxPage) maxPage = parsed;
          }
        }
      } else if (tag === "div") {
        depth -= 1;
      }
    },
    finish: () => ({ hasPagination: found, pageParamKey, currentPage, maxPage }),
  };
}

export async function parseYardConnectAjaxResponse(
  body: PageBody,
  options: YardConnectListingOptions,
): Promise<YardConnectAjaxPage> {
  const table = createTableParser(options);
  const grid = createGridCardParser(options);
  const pagination = createPaginationParser();
  const sections = [table, grid, pagination] as const;

  let outsideLen = 0;
  const outsideParts: string[] = [];

  await parseHtmlStream(body, {
    onOpenTag(tag, attribs) {
      const active = sections.find((s) => s.isActive());

      if (active !== undefined) {
        active.onOpenTag(tag, attribs);

        return;
      }

      for (const s of sections) {
        s.onOpenTag(tag, attribs);

        if (s.isActive()) return;
      }
    },
    onText(chunk) {
      const active = sections.find((s) => s.isActive());

      if (active !== undefined) {
        active.onText(chunk);

        return;
      }

      if (outsideLen < 256) {
        const piece = chunk.slice(0, 256 - outsideLen);
        outsideParts.push(piece);
        outsideLen += piece.length;
      }
    },
    onCloseTag(tag, isImplied) {
      sections.find((s) => s.isActive())?.onCloseTag(tag, isImplied);
    },
  });

  if (!table.wasFound() && !grid.wasFound()) {
    const notice = normalizeSpace(outsideParts.join(""));

    if (EMPTY_NOTICE_RE.test(notice)) return { kind: "empty" };

    throw new Error(
      `${options.label} admin-ajax response missing YardConnect table and grid (preview: "${notice.slice(0, 80)}").`,
    );
  }

  return {
    kind: "populated",
    tableRows: table.finish(),
    gridCards: grid.finish(),
    ...pagination.finish(),
  };
}

/** Deterministic 64-bit fingerprint of table order and non-expiring fields (excludes rotating photo URLs). */
function fingerprintTableRows(rows: readonly YardConnectTableRow[]): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  let pos = 0;

  for (const r of rows) {
    const seg = `${r.stockNumber ?? ""}\u001f${r.location ?? ""}\u001f${r.year ?? ""}\u001f${r.make ?? ""}\u001f${r.model ?? ""}\u001f${r.color ?? ""}\u001f${r.engine ?? ""}\u001f${r.transmission ?? ""}\u001f${r.row ?? ""}\u001f${r.availableDate ?? ""}\u001f${r.hasNoImagePlaceholder ? "0" : "1"}\u001e`;

    for (let i = 0; i < seg.length; i += 1) {
      const ch = seg.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ ((ch + pos++) & 0xffff), 0x85ebca6b) >>> 0;
    }
  }

  return `${rows.length}:${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function usableText(value: string | null): string | null {
  const clean = optionalCleanText(value, { requireAlnum: true });

  return clean !== null && !EXTRA_UNKNOWN_RE.test(clean) ? clean : null;
}

function assertLocationProvenance(
  label: string,
  yard: YardConnectProYardConfig,
  actualLocation: string | null,
  kind: "table row" | "grid card",
  index: number,
): void {
  const expected = yard.tableLocationLabel?.trim();

  if (expected && normalizeUpper(actualLocation ?? "") !== normalizeUpper(expected)) {
    throw new Error(
      `${label} yard "${yard.code}" ${kind} ${index} reported location "${actualLocation ?? ""}" instead of "${expected}"; refusing cross-yard misattribution.`,
    );
  }
}

function verifyPositionalGridCards(input: {
  readonly label: string;
  readonly yardCode: string;
  readonly pageNumber: number;
  readonly pageSize: number;
  readonly tableRows: readonly YardConnectTableRow[];
  readonly gridCards: readonly YardConnectGridCard[];
  readonly resolvedStocks: Map<string, string | null>;
}): void {
  const sliceStart = (input.pageNumber - 1) * input.pageSize;

  if (input.pageNumber === 1) {
    if (input.gridCards.length > input.tableRows.length) {
      throw new Error(
        `${input.label} yard "${input.yardCode}" page 1 returned ${input.gridCards.length} grid cards for only ${input.tableRows.length} table rows.`,
      );
    }
  } else {
    const expectedCount = Math.min(
      input.pageSize,
      Math.max(0, input.tableRows.length - sliceStart),
    );

    if (input.gridCards.length === 0 || input.gridCards.length !== expectedCount) {
      throw new Error(
        `${input.label} yard "${input.yardCode}" page ${input.pageNumber} returned ${input.gridCards.length} grid cards; expected ${expectedCount}.`,
      );
    }
  }

  for (const card of input.gridCards) {
    const rowIndex = sliceStart + card.index;
    const tableRow = input.tableRows[rowIndex];

    if (tableRow === undefined) {
      throw new Error(
        `${input.label} yard "${input.yardCode}" page ${input.pageNumber} grid card ${card.index} exceeds table row count ${input.tableRows.length}.`,
      );
    }

    const expectedTitle = normalizeUpper(
      [
        tableRow.year !== null ? String(tableRow.year) : "",
        tableRow.make ?? "",
        tableRow.model ?? "",
      ]
        .filter((p) => p.length > 0)
        .join(" "),
    );

    if (normalizeUpper(card.title) !== expectedTitle) {
      throw new Error(
        `${input.label} yard "${input.yardCode}" page ${input.pageNumber} card ${card.index} title "${card.title}" does not match table row ${rowIndex} ("${expectedTitle}").`,
      );
    }

    if (normalizeUpper(card.row ?? "") !== normalizeUpper(tableRow.row ?? "")) {
      throw new Error(
        `${input.label} yard "${input.yardCode}" page ${input.pageNumber} card ${card.index} row "${card.row ?? ""}" does not match table row ${rowIndex} ("${tableRow.row ?? ""}").`,
      );
    }

    if (
      tableRow.stockNumber !== null &&
      card.stockNumber !== null &&
      normalizeUpper(tableRow.stockNumber) !== normalizeUpper(card.stockNumber)
    ) {
      throw new Error(
        `${input.label} yard "${input.yardCode}" page ${input.pageNumber} card ${card.index} data-stock-number "${card.stockNumber}" disagrees with table row ${rowIndex} ("${tableRow.stockNumber}").`,
      );
    }

    if (tableRow.stockNumber === null) {
      input.resolvedStocks.set(String(rowIndex), card.stockNumber);
    }
  }
}

function buildYardObservations(
  label: string,
  yardCode: string,
  tableRows: readonly YardConnectTableRow[],
  resolvedStocks: ReadonlyMap<string, string | null>,
) {
  const cars: RawRowObservation<YardConnectProRow>[] = [];
  const rejected: RejectedRowObservation[] = [];

  for (const row of tableRows) {
    const stockNumber =
      row.stockNumber !== null ? row.stockNumber : resolvedStocks.get(String(row.index));

    if (stockNumber === undefined) {
      throw new Error(`${label} yard "${yardCode}" row ${row.index} was never matched to a card.`);
    }

    if (stockNumber === null) {
      rejected.push({
        yardCode,
        vin: null,
        reason: "Missing data-stock-number on YardConnect Pro vehicle card.",
        context: {
          stockNumber: null,
          partialVin: null,
          year: row.year,
          make: row.make,
          model: row.model,
        },
      });
      continue;
    }

    const validatedPhoto = validateYardSmartActiveStorageUrl(row.photoUrl);

    cars.push({
      yardCode,
      identityKey: stockNumber,
      row: {
        stockNumber,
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
      photoMirror: validatedPhoto !== null ? { sourceUrl: validatedPhoto } : undefined,
    });
  }

  return { cars, rejected };
}

export function createYardConnectProSource(
  config: YardConnectProConfig,
): SourceDefinition<YardConnectProRow, YardConnectProState> {
  if (config.yards.length === 0) {
    throw new Error(`${config.label} YardConnect Pro config must declare at least one yard.`);
  }

  const perYard = config.searchPath === "yard-website";

  const searchUrl = (yard: YardConnectProYardConfig): string => {
    if (perYard === false) return `${config.origin}${config.searchPath}`;
    const url = URL.parse(yard.websiteUrl ?? "");

    if (url?.origin === config.origin) return url.href;

    throw new Error(
      `${config.label} yard "${yard.code}" needs an inventory page on ${config.origin}.`,
    );
  };

  const bootstrapKey = `${config.source}:bootstrap`;
  const yards = config.yards.map((yard) => yardDefinition({ source: config.source, ...yard }));
  const yardConfigByCode = new Map(config.yards.map((yard) => [yard.code, yard]));

  const buildAjaxPageRequest = (input: {
    readonly ajaxUrl: string;
    readonly nonce: string;
    readonly yard: YardConnectProYardConfig;
    readonly pageNumber: number;
    readonly pageParamKey: string | null;
  }): PageRequest => {
    const params = new URLSearchParams({
      action: "yardconnect_search_vehicles",
      nonce: input.nonce,
    });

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
      retryableStatuses: [...RETRYABLE_5XX],
      deferrableStatuses: [...DEFERRABLE_STATUSES],
      extraHeaders: {
        Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        "X-Requested-With": "XMLHttpRequest",
        Referer: searchUrl(input.yard),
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
      pages: (perYard ? config.yards : config.yards.slice(0, 1)).map((yard) =>
        htmlPageRequest({
          key: perYard ? `${bootstrapKey}:${yard.code}` : bootstrapKey,
          kind: "directory",
          yardCode: perYard ? yard.code : undefined,
          url: searchUrl(yard),
          retryableStatuses: RETRYABLE_5XX,
          deferrableStatuses: DEFERRABLE_STATUSES,
          extraHeaders: { Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8" },
        }),
      ),
      initialState: { ajaxUrl: null, nonce: null, pageParamKey: null, pendingByYard: {} },
    }),
    async read(page, body, ctx) {
      if (page.kind === "directory") {
        const target = perYard ? yardConfigByCode.get(page.yardCode ?? "") : undefined;
        const bootstrap = parseYardConnectBootstrap(body.body, config, target);
        const targets = target === undefined ? config.yards : [target];

        return {
          // Finish this form's listings before the next bootstrap replaces its nonce.
          nextPlacement: "front",
          next: targets.map((yard) =>
            buildAjaxPageRequest({
              ajaxUrl: bootstrap.ajaxUrl,
              nonce: bootstrap.nonce,
              yard,
              pageNumber: 1,
              pageParamKey: null,
            }),
          ),
          state: { ...bootstrap, pageParamKey: null, pendingByYard: {} },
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

      const parsed = await parseYardConnectAjaxResponse(body, {
        label: config.label,
        singleYard: config.locationParam === undefined && yard.tableLocationLabel === undefined,
      });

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

      const tableFingerprint = fingerprintTableRows(parsed.tableRows);
      const pending = pageNumber > 1 ? ctx.state.pendingByYard[yard.code] : undefined;

      if (pageNumber > 1) {
        if (pending === undefined) {
          throw new Error(
            `${config.label} yard "${yard.code}" received page ${pageNumber} without pending page-1 state.`,
          );
        }

        if (tableFingerprint !== pending.tableFingerprint) {
          return {
            retryable: {
              kind: "census-drift",
              reason: `${config.label} yard "${yard.code}" inventory table drifted between page 1 and page ${pageNumber}.`,
            },
          };
        }
      }

      if (
        pageNumber > 1
          ? parsed.currentPage !== pageNumber
          : parsed.currentPage !== null && parsed.currentPage !== 1
      ) {
        throw new Error(
          `${config.label} yard "${yard.code}" requested page ${pageNumber} but pagination rendered page ${String(parsed.currentPage)}.`,
        );
      }

      for (const row of parsed.tableRows) {
        assertLocationProvenance(config.label, yard, row.location, "table row", row.index);
      }

      for (const card of parsed.gridCards) {
        assertLocationProvenance(config.label, yard, card.location, "grid card", card.index);
      }

      if (pageNumber === 1) {
        const pageSize = parsed.gridCards.length;

        const missingIndices = parsed.tableRows
          .filter((row) => row.stockNumber === null)
          .map((row) => row.index);

        if (missingIndices.length > 0 && pageSize === 0) {
          throw new Error(
            `${config.label} yard "${yard.code}" has ${missingIndices.length} table rows without data-stock-number and 0 grid cards.`,
          );
        }

        const resolvedStocks = new Map<string, string | null>();

        verifyPositionalGridCards({
          label: config.label,
          yardCode: yard.code,
          pageNumber: 1,
          pageSize,
          tableRows: parsed.tableRows,
          gridCards: parsed.gridCards,
          resolvedStocks,
        });

        const laterMissing = missingIndices.filter((idx) => idx >= pageSize);
        const pageParamKey = parsed.pageParamKey ?? ctx.state.pageParamKey;

        if (laterMissing.length > 0) {
          const neededPagesSet = new Set<number>();

          for (const rowIndex of laterMissing) {
            const targetPage = Math.floor(rowIndex / pageSize) + 1;

            if (!parsed.hasPagination || pageParamKey === null) {
              throw new Error(
                `${config.label} yard "${yard.code}" requires page ${targetPage} for row ${rowIndex}, but pagination markup is missing.`,
              );
            }

            if (targetPage > parsed.maxPage) {
              throw new Error(
                `${config.label} yard "${yard.code}" row ${rowIndex} requires page ${targetPage}, exceeding advertised maxPage ${parsed.maxPage}.`,
              );
            }

            neededPagesSet.add(targetPage);
          }

          const neededPages = [...neededPagesSet].sort((a, b) => a - b);

          return {
            bufferedCount: parsed.tableRows.length,
            claimedTotal: { scope: "yard", count: parsed.tableRows.length },
            next: neededPages.map((targetPage) =>
              buildAjaxPageRequest({ ajaxUrl, nonce, yard, pageNumber: targetPage, pageParamKey }),
            ),
            nextPlacement: "front",
            state: {
              ...ctx.state,
              pageParamKey,
              pendingByYard: {
                ...ctx.state.pendingByYard,
                [yard.code]: {
                  tableFingerprint,
                  pageSize,
                  remainingPages: neededPages,
                  resolvedStocksByIndex: Object.fromEntries(resolvedStocks),
                },
              },
            },
          };
        }

        const { cars, rejected } = buildYardObservations(
          config.label,
          yard.code,
          parsed.tableRows,
          resolvedStocks,
        );

        return {
          cars,
          rejected: rejected.length > 0 ? rejected : undefined,
          claimedTotal: { scope: "yard", count: parsed.tableRows.length },
          empty: parsed.tableRows.length === 0 ? { kind: "confirmed-empty" } : undefined,
          state: { ...ctx.state, pageParamKey },
        };
      }

      if (pending === undefined) {
        throw new Error(
          `${config.label} yard "${yard.code}" received page ${pageNumber} without pending page-1 state.`,
        );
      }

      const resolvedStocks = new Map<string, string | null>(
        Object.entries(pending.resolvedStocksByIndex),
      );

      verifyPositionalGridCards({
        label: config.label,
        yardCode: yard.code,
        pageNumber,
        pageSize: pending.pageSize,
        tableRows: parsed.tableRows,
        gridCards: parsed.gridCards,
        resolvedStocks,
      });

      const remainingPages = pending.remainingPages.filter((p) => p !== pageNumber);

      if (remainingPages.length > 0) {
        return {
          bufferedCount: parsed.gridCards.length,
          state: {
            ...ctx.state,
            pendingByYard: {
              ...ctx.state.pendingByYard,
              [yard.code]: {
                ...pending,
                remainingPages,
                resolvedStocksByIndex: Object.fromEntries(resolvedStocks),
              },
            },
          },
        };
      }

      const { cars, rejected } = buildYardObservations(
        config.label,
        yard.code,
        parsed.tableRows,
        resolvedStocks,
      );

      const nextPending = Object.fromEntries(
        Object.entries(ctx.state.pendingByYard).filter(([code]) => code !== yard.code),
      );

      return {
        cars,
        rejected: rejected.length > 0 ? rejected : undefined,
        claimedTotal: { scope: "yard", count: parsed.tableRows.length },
        state: { ...ctx.state, pendingByYard: nextPending },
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
      const cleanColor = usableText(row.color);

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
        color: cleanColor !== null ? normalizeCanonicalColor(cleanColor) : null,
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
        detailsUrl: perYard ? yard.websiteUrl : null,
        partsUrl: config.partsUrl ?? null,
        pricesUrl: config.pricesUrl ?? null,
        engine: usableText(row.engine),
        trim: null,
        transmission: usableText(row.transmission),
      });
    },
  };
}
