import * as Engine from "../engine/public.ts";

export const STANDARD_VEHICLES_DATATABLE_INIT =
  '$(document).ready(function(){$("#vehicles").dataTable({bLengthChange:true,"iDisplayLength":10,bInfo:false,responsive:true,"bAutoWidth":false,"pagingType":"full_numbers","order":[[6,"desc"]]});});';

export const UNKNOWN_TEXT_RE = /^(?:unknown|other|n\/?a|none|null|undefined|[-?]+)$/iu;

const BASE_NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

export interface HtmlElementBlock {
  readonly tag: string;
  readonly body: string;
}

export interface YardConfig {
  readonly source: Engine.IngestionSource;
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
  readonly mapUrl?: string | undefined;
  readonly initialMinimumCount: number;
}

export function yardDefinition(config: YardConfig): Engine.YardDefinition {
  return {
    code: config.code,
    name: config.name,
    operator: config.operator,
    address: config.address,
    city: config.city,
    state: config.state,
    stateName: config.stateName,
    postalCode: config.postalCode,
    lat: config.lat,
    lng: config.lng,
    websiteUrl: config.websiteUrl,
    phone: config.phone,
    email: config.email,
    mapUrl: config.mapUrl ?? null,
    service: Engine.YardService.resolve(config.source, config.code),
    initialMinimumCount: config.initialMinimumCount,
  };
}

export function htmlPageRequest(input: {
  readonly key: string;
  readonly kind: Engine.PageKind;
  readonly url: string;
  readonly yardCode?: string | undefined;
  readonly slice?: Engine.PageSlice | undefined;
  readonly followRedirects?: boolean | undefined;
  readonly allowedStatuses?: readonly number[] | undefined;
  readonly retryableStatuses?: readonly number[] | undefined;
  readonly deferrableStatuses?: readonly number[] | undefined;
  readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
}): Engine.PageRequest {
  return {
    key: input.key,
    kind: input.kind,
    url: input.url,
    expectedMime: "text/html",
    followRedirects: input.followRedirects ?? false,
    yardCode: input.yardCode,
    slice: input.slice,
    allowedStatuses: input.allowedStatuses !== undefined ? [...input.allowedStatuses] : undefined,
    retryableStatuses:
      input.retryableStatuses !== undefined ? [...input.retryableStatuses] : undefined,
    deferrableStatuses:
      input.deferrableStatuses !== undefined ? [...input.deferrableStatuses] : undefined,
    extraHeaders: input.extraHeaders,
  };
}

export function guardFailure(yardCode: string, detail: string) {
  return {
    yardGuardFailure: {
      yardCode,
      reason: "owner-or-config-changed" as const,
      detail,
    },
  };
}

/** Fail-closed comment, script, and style stripper. Rejects unclosed raw-text elements. */
export function stripHtmlRawText(html: string): string {
  const clean = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");

  if (/<!--|<(?:script|style)\b/iu.test(clean)) {
    throw new Error("Unclosed inventory HTML comment, script, or style element.");
  }

  return clean;
}

export function assertCompleteHtml(
  raw: string,
  label: string,
  options?: {
    readonly requireBodyClose?: boolean | undefined;
    readonly requireUniqueRoot?: boolean | undefined;
  },
): string {
  const clean = stripHtmlRawText(raw);

  if (options?.requireUniqueRoot === true) {
    for (const pattern of [/<html\b/giu, /<body\b/giu, /<\/body\s*>/giu, /<\/html\s*>/giu]) {
      if ([...clean.matchAll(pattern)].length !== 1) {
        throw new Error(`${label} HTML is incomplete or has duplicate root tags.`);
      }
    }
  }

  const endRe =
    options?.requireBodyClose === true ? /<\/body\s*>\s*<\/html\s*>\s*$/iu : /<\/html\s*>\s*$/iu;

  if (!endRe.test(clean)) {
    throw new Error(`${label} HTML is truncated (missing closing document tag).`);
  }

  return clean;
}

export function extractRawScripts(raw: string): readonly string[] {
  const withoutComments = raw.replace(/<!--[\s\S]*?-->/gu, "");

  return [...withoutComments.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/giu)].map(
    (m) => m[1] ?? "",
  );
}

export type DataTableExpectation =
  | { readonly kind: "exact"; readonly value: string }
  | { readonly kind: "pattern"; readonly pattern: RegExp };

export function assertSingleVehiclesDataTable(
  raw: string,
  expected: DataTableExpectation,
  label: string,
  filter: (script: string) => boolean = (s) => s.includes("#vehicles"),
): void {
  const scripts = extractRawScripts(raw).filter(filter);
  const normalized = scripts[0]?.replace(/\s+/gu, "") ?? "";

  const matches =
    expected.kind === "exact" ? normalized === expected.value : expected.pattern.test(normalized);

  if (scripts.length !== 1 || !matches) {
    throw new Error(
      `${label} inline DataTable initialization changed; re-establish complete enumeration before retrying.`,
    );
  }
}

/** Exact attribute extraction; throws if the attribute is duplicated on the same tag. */
export function readTagAttribute(tag: string, name: string): string | null {
  const target = name.toLowerCase();

  const matches = [
    ...tag.matchAll(/([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu),
  ].filter((m) => m[1]?.toLowerCase() === target);

  if (matches.length > 1) {
    throw new Error(`Duplicate inventory HTML attribute "${name}".`);
  }

  const found = matches[0];

  return found !== undefined ? (found[2] ?? found[3] ?? found[4] ?? "") : null;
}

/** Balanced element extraction; throws on any unclosed element. */
export function extractBalancedElements(
  raw: string,
  tagName: string,
  selected: (openingTag: string) => boolean = () => true,
): readonly HtmlElementBlock[] {
  const blocks: HtmlElementBlock[] = [];
  let opening: { readonly tag: string; readonly end: number } | null = null;
  let depth = 0;

  for (const match of raw.matchAll(new RegExp(`<\\/?${tagName}\\b[^>]*>`, "giu"))) {
    const tag = match[0];

    if (opening === null) {
      if (!tag.startsWith("</") && selected(tag)) {
        opening = { tag, end: match.index + tag.length };
        depth = 1;
      }
    } else if (tag.startsWith("</")) {
      depth -= 1;

      if (depth === 0) {
        blocks.push({ tag: opening.tag, body: raw.slice(opening.end, match.index) });
        opening = null;
      }
    } else {
      depth += 1;
    }
  }

  if (opening !== null) {
    throw new Error(`Unclosed HTML <${tagName}> element.`);
  }

  return blocks;
}

/** Strict non-nested element extraction; rejects nested or unclosed tags. */
export function extractStrictElements(html: string, tagName: string): readonly HtmlElementBlock[] {
  const pattern = new RegExp(`(<${tagName}\\b[^>]*>)([\\s\\S]*?)<\\/${tagName}\\s*>`, "giu");
  const matches = [...html.matchAll(pattern)];

  if (
    matches.length !== [...html.matchAll(new RegExp(`<${tagName}\\b`, "giu"))].length ||
    matches.length !== [...html.matchAll(new RegExp(`<\\/${tagName}\\s*>`, "giu"))].length
  ) {
    throw new Error(`Malformed or nested <${tagName}> region.`);
  }

  return matches.map((m) => ({ tag: m[1] ?? "", body: m[2] ?? "" }));
}

export function extractTableSections(tableInnerHtml: string) {
  if (/<table\b/iu.test(tableInnerHtml)) {
    throw new Error("Nested inventory table is not allowed.");
  }

  const outside = tableInnerHtml.replace(/<(thead|tbody)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");

  if (/<\/?(?:tr|td|th)\b/iu.test(outside)) {
    throw new Error("Inventory cells found outside <thead>/<tbody>.");
  }

  const section = (name: "thead" | "tbody"): string => {
    const matches = [
      ...tableInnerHtml.matchAll(
        new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}\\s*>`, "giu"),
      ),
    ];

    const content = matches[0]?.[1];

    if (
      matches.length !== 1 ||
      content === undefined ||
      [...tableInnerHtml.matchAll(new RegExp(`<\\/?${name}\\b`, "giu"))].length !== 2
    ) {
      throw new Error(`Expected exactly one complete <${name}> section.`);
    }

    return content;
  };

  return { head: section("thead"), body: section("tbody") };
}

export function decodeStrictHtmlText(
  raw: string,
  options?: {
    readonly extraEntities?: ReadonlyMap<string, string> | undefined;
    readonly optional?: boolean | undefined;
    readonly maxLength?: number | undefined;
    readonly brToSpace?: boolean | undefined;
    readonly collapseWhitespace?: boolean | undefined;
  },
): string {
  const prepared = options?.brToSpace === true ? raw.replace(/<br\s*\/?>/giu, " ") : raw;

  const tagStripped = prepared.replace(
    /<[^>"']*(?:"[^"]*"[^>"']*|'[^']*'[^>"']*)*>/gu,
    options?.brToSpace === true ? "" : " ",
  );

  let valid = true;

  const decoded = tagStripped.replace(
    /&(#x[\da-f]+|#\d+|[a-z][a-z\d]*);/giu,
    (entity: string, key: string) => {
      if (!key.startsWith("#")) {
        const lower = key.toLowerCase();
        const found = options?.extraEntities?.get(lower) ?? BASE_NAMED_ENTITIES.get(lower);

        if (found === undefined) {
          if (options?.optional === true) {
            valid = false;

            return "";
          }

          throw new Error(`Unsupported HTML entity ${entity}.`);
        }

        return found;
      }

      const hex = /^#x/iu.test(key);
      const code = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);

      if (code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        if (options?.optional === true) {
          valid = false;

          return "";
        }

        throw new Error(`Invalid numeric HTML character reference ${entity}.`);
      }

      return String.fromCodePoint(code);
    },
  );

  const normalized =
    options?.collapseWhitespace === false ? decoded.trim() : decoded.replace(/\s+/gu, " ").trim();

  if (options?.maxLength !== undefined && normalized.length > options.maxLength) {
    if (options.optional === true) return "";
    throw new Error(`Decoded HTML text exceeded ${options.maxLength} characters.`);
  }

  return valid ? normalized : "";
}

export function decodeLenientHtmlText(raw: string): string {
  return raw
    .replace(/<[^>]+>/gu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#0*39;|&apos;/giu, "'")
    .replace(/&nbsp;/giu, " ")
    .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);

      return Number.isFinite(code) &&
        code > 0 &&
        code <= 0x10ffff &&
        !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#(\d+);/gu, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);

      return Number.isFinite(code) &&
        code > 0 &&
        code <= 0x10ffff &&
        !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/\s+/gu, " ")
    .trim();
}

export function assertSingleCanonicalLink(html: string, expectedHref: string, label: string): void {
  const canonicals = [...html.matchAll(/<link\b[^>]*>/giu)].filter(
    ([tag]) => readTagAttribute(tag, "rel") === "canonical",
  );

  if (
    canonicals.length !== 1 ||
    readTagAttribute(canonicals[0]?.[0] ?? "", "href") !== expectedHref
  ) {
    throw new Error(`${label} canonical link changed or is missing.`);
  }
}

export function hasHtmlContinuationControls(
  html: string,
  options?: {
    readonly baseUrl?: string | undefined;
    readonly origin?: string | undefined;
    readonly inventoryPathRe?: RegExp | undefined;
    readonly checkPaginationClasses?: boolean | undefined;
    readonly checkButtonsAndLinks?: boolean | undefined;
  },
): boolean {
  if (
    options?.checkPaginationClasses === true &&
    /<form\b|\bclass\s*=\s*["'][^"']*\b(?:pagination|page-numbers)\b/iu.test(html)
  ) {
    return true;
  }

  if (options?.checkButtonsAndLinks === true) {
    for (const match of html.matchAll(/<(a|button)\b([^>]*)>([\s\S]*?)<\/\1\s*>/giu)) {
      const attrs = match[2] ?? "";
      const text = decodeLenientHtmlText(match[3] ?? "");

      if (
        /paginat|page-link|page-numbers|load.?more/iu.test(
          readTagAttribute(attrs, "class") ?? "",
        ) ||
        /\b(?:next|prev|last)\b/iu.test(readTagAttribute(attrs, "rel") ?? "") ||
        /[?&](?:page|paged|p|offset|start)=\d+|\/page\/\d+(?:[/?#]|$)/iu.test(
          readTagAttribute(attrs, "href") ?? "",
        ) ||
        /^(?:next(?: page)?|previous(?: page)?|load more|show more)$/iu.test(text)
      ) {
        return true;
      }
    }

    for (const [tag] of html.matchAll(/<(?:div|nav|ul|li|button|input)\b[^>]*>/giu)) {
      if (
        /paginat|page-numbers|load.?more/iu.test(readTagAttribute(tag, "class") ?? "") ||
        ["data-next-page", "data-next-url", "data-next-cursor"].some(
          (attr) => readTagAttribute(tag, attr) !== null,
        )
      ) {
        return true;
      }
    }

    for (const match of decodeLenientHtmlText(html).matchAll(
      /\b(?:displaying|showing)\s+(\d+)(?:\s*-\s*(\d+))?\s+of\s+(\d+)/giu,
    )) {
      if (Number(match[2] ?? match[1]) < Number(match[3])) return true;
    }
  }

  if (options?.baseUrl !== undefined && options.origin !== undefined) {
    for (const [tag] of html.matchAll(/<a\b[^>]*>/giu)) {
      const href = readTagAttribute(tag, "href");
      const rel = readTagAttribute(tag, "rel") ?? "";

      if (rel.toLowerCase().split(/\s+/u).includes("next")) return true;

      if (href !== null) {
        const url = URL.parse(decodeLenientHtmlText(href), options.baseUrl);

        if (
          url?.origin === options.origin &&
          (options.inventoryPathRe === undefined || options.inventoryPathRe.test(url.pathname)) &&
          (url.searchParams.size > 0 || /\/page\//iu.test(url.pathname))
        ) {
          return true;
        }
      }
    }
  }

  return false;
}

export function isUsableText(value: string): boolean {
  const trimmed = value.trim();

  return (
    trimmed.length > 0 &&
    /[A-Z0-9]/iu.test(trimmed) &&
    !/^(?:unknown|other|n\/?a|null|none|undefined)$/iu.test(trimmed)
  );
}

export function optionalCleanText(
  raw: string | null | undefined,
  options?: {
    readonly requireAlnum?: boolean | undefined;
    readonly rejectStars?: boolean | undefined;
  },
): string | null {
  const value = raw?.trim() ?? "";

  if (
    value.length === 0 ||
    value.length > 100 ||
    /[<>]/u.test(value) ||
    [...value].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
  ) {
    return null;
  }

  if (options?.requireAlnum === true && !/[a-z0-9]/iu.test(value)) return null;

  const rejectRe =
    options?.rejectStars === true
      ? /^(?:other|unknown|n\/?a|none|null|undefined|[?*-]+)$/iu
      : UNKNOWN_TEXT_RE;

  return rejectRe.test(value) ? null : value;
}

export function isRepeatedCharVin(vin: string): boolean {
  return /^([A-Z0-9])\1+$/u.test(vin);
}

export function formatUtcDate(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

export function parseCalendarDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));

  return year >= 1886 &&
    year <= 2100 &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? date.toISOString().slice(0, 10)
    : null;
}

export function parseUsSlashDate(
  raw: string,
  options?: {
    readonly format?: "date" | "iso-midnight" | undefined;
    readonly twoDigitCutoff?: number | undefined;
    readonly allowSingleDigit?: boolean | undefined;
    readonly requireFourDigitYear?: boolean | undefined;
    readonly requireTwoDigitYear?: boolean | undefined;
    readonly maxDateIso?: string | undefined;
    readonly maxTimeMs?: number | undefined;
  },
): string | null {
  const trimmed = raw.trim();

  const re =
    options?.requireFourDigitYear === true
      ? /^(\d{2})\/(\d{2})\/(\d{4})$/u
      : options?.requireTwoDigitYear === true
        ? /^(\d{2})\/(\d{2})\/(\d{2})$/u
        : options?.allowSingleDigit === true
          ? /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/u
          : /^(\d{2})\/(\d{2})\/(\d{2}|\d{4})$/u;

  const match = re.exec(trimmed);

  if (match === null) return null;

  const month = Number(match[1]);
  const day = Number(match[2]);
  const yearToken = match[3] ?? "";

  const year =
    yearToken.length === 2
      ? options?.twoDigitCutoff !== undefined && Number(yearToken) >= options.twoDigitCutoff
        ? 1900 + Number(yearToken)
        : 2000 + Number(yearToken)
      : Number(yearToken);

  const isoDate = parseCalendarDate(year, month, day);

  if (isoDate === null) return null;

  if (options?.maxDateIso !== undefined && isoDate > options.maxDateIso) return null;

  const isoMidnight = `${isoDate}T00:00:00.000Z`;

  if (options?.maxTimeMs !== undefined && Date.parse(isoMidnight) > options.maxTimeMs) return null;

  return options?.format === "iso-midnight" ? isoMidnight : isoDate;
}

export function parseUsDotDate(raw: string): string | null {
  const match = /^(\d{2})\.(\d{2})\.(\d{2})$/u.exec(raw.trim());

  return match !== null
    ? parseCalendarDate(2000 + Number(match[3]), Number(match[1]), Number(match[2]))
    : null;
}

export function parseIsoDateMidnight(raw: string): string | null {
  const trimmed = raw.trim();

  if (!/^\d{4}-\d{2}-\d{2}$/u.test(trimmed)) return null;

  const date = new Date(`${trimmed}T00:00:00.000Z`);

  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === trimmed
    ? date.toISOString()
    : null;
}

/**
 * Pure static parser for Sucuri's literal-concatenation HTTP 307 challenge.
 * Remote JavaScript is parsed strictly as data and never evaluated.
 */
export function parseSucuriChallengeCookie(html: string): string {
  if (html.length > 16_384) {
    throw new Error("Sucuri challenge HTML exceeds 16 KiB.");
  }

  const payloads = [...html.matchAll(/\bS='([A-Za-z0-9+/]+={0,2})';/gu)];
  const encoded = payloads[0]?.[1];

  if (payloads.length !== 1 || encoded === undefined) {
    throw new Error("Sucuri base64 challenge payload shape changed.");
  }

  const script = atob(encoded);

  const match =
    /^([a-z])=(.*?);document\.cookie=(.*?) \+ ([a-z]) \+ ';path=\/;max-age=86400;SameSite=Lax;Secure'; location\.reload\(\);$/u.exec(
      script,
    );

  if (match === null || match[1] !== match[4]) {
    throw new Error("Sucuri cookie assignment shape changed.");
  }

  const concatenate = (expression: string): string => {
    const terms = expression.split(/\s*\+\s*/u);

    if (terms.length > 100) {
      throw new Error("Sucuri challenge expression is oversized.");
    }

    return terms
      .map((term) => {
        const charMatch = /^String\.fromCharCode\((\d{1,3})\)$/u.exec(term);

        if (charMatch !== null) {
          const code = Number(charMatch[1]);

          if (code >= 32 && code <= 126) return String.fromCharCode(code);
        }

        const literalMatch = /^(?:'([A-Za-z0-9_=]*)'|"([A-Za-z0-9_=]*)")$/u.exec(term);

        if (literalMatch !== null) return literalMatch[1] ?? literalMatch[2] ?? "";

        throw new Error("Sucuri challenge expression contains an unsupported term.");
      })
      .join("");
  };

  const cookie = concatenate(match[3] ?? "") + concatenate(match[2] ?? "");

  if (!/^sucuri_cloudproxy_uuid_[a-f0-9]{9}=[a-f0-9]{32}$/u.test(cookie)) {
    throw new Error("Sucuri cookie name or value format changed.");
  }

  return cookie;
}

export interface VehicleFieldOverrides {
  readonly source: Engine.IngestionSource;
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly color?: string | null | undefined;
  readonly stockNumber?: string | null | undefined;
  readonly imageUrl?: string | null | undefined;
  readonly availableDate?: string | null | undefined;
  readonly section?: string | null | undefined;
  readonly row?: string | null | undefined;
  readonly space?: string | null | undefined;
  readonly detailsUrl?: string | null | undefined;
  readonly partsUrl?: string | null | undefined;
  readonly pricesUrl?: string | null | undefined;
  readonly engine?: string | null | undefined;
  readonly trim?: string | null | undefined;
  readonly transmission?: string | null | undefined;
}

export function acceptYardVehicle(
  yard: Engine.YardDefinition,
  fallbackCoords: { readonly lat: number; readonly lng: number },
  fields: VehicleFieldOverrides,
): Engine.VehicleResult {
  return Engine.VehicleResult.accepted({
    source: fields.source,
    vin: fields.vin,
    year: fields.year,
    make: fields.make,
    model: fields.model,
    color: fields.color ?? null,
    stockNumber: fields.stockNumber ?? null,
    imageUrl: fields.imageUrl ?? null,
    availableDate: fields.availableDate ?? null,
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: yard.stateName,
    stateAbbr: yard.state,
    lat: yard.lat ?? fallbackCoords.lat,
    lng: yard.lng ?? fallbackCoords.lng,
    section: fields.section ?? null,
    row: fields.row ?? null,
    space: fields.space ?? null,
    detailsUrl: fields.detailsUrl ?? null,
    partsUrl: fields.partsUrl ?? null,
    pricesUrl: fields.pricesUrl ?? null,
    engine: fields.engine ?? null,
    trim: fields.trim ?? null,
    transmission: fields.transmission ?? null,
  });
}

/**
 * Resolves intra-yard VIN conflicts and optional deterministic ordering before
 * handing rows to the engine so single-table sources match exact legacy
 * conflict-rejection semantics while keeping bad-row VIN presence protection.
 */
export function resolveTableRows<TRow>(input: {
  readonly yardCode: string;
  readonly rows: readonly TRow[];
  readonly extractVin: (row: TRow) => string | null;
  readonly claimKey: (row: TRow) => string;
  readonly extractStock?: ((row: TRow) => string | null) | undefined;
  readonly stockClaimKey?: ((row: TRow) => string) | undefined;
  readonly sort?: ((a: TRow, b: TRow) => number) | undefined;
  readonly rejectDuplicateVinEvenIfIdentical?: boolean | undefined;
  readonly rejectDuplicateStockAcrossVins?: boolean | undefined;
}) {
  const vinClaims = new Map<string, Set<string>>();
  const vinCounts = new Map<string, number>();
  const stockClaims = new Map<string, Set<string>>();
  const stockVins = new Map<string, Set<string>>();

  for (const row of input.rows) {
    const vin = input.extractVin(row);

    if (vin !== null) {
      vinCounts.set(vin, (vinCounts.get(vin) ?? 0) + 1);
      const set = vinClaims.get(vin) ?? new Set<string>();
      set.add(input.claimKey(row));
      vinClaims.set(vin, set);
    }

    const stock = input.extractStock?.(row) ?? null;

    if (stock !== null) {
      if (input.stockClaimKey !== undefined) {
        const sSet = stockClaims.get(stock) ?? new Set<string>();
        sSet.add(input.stockClaimKey(row));
        stockClaims.set(stock, sSet);
      }

      if (vin !== null) {
        const vSet = stockVins.get(stock) ?? new Set<string>();
        vSet.add(vin);
        stockVins.set(stock, vSet);
      }
    }
  }

  const ordered = input.sort !== undefined ? [...input.rows].sort(input.sort) : input.rows;
  const cars: Engine.RawRowObservation<TRow>[] = [];
  const rejected: Engine.RejectedRowObservation[] = [];

  for (let i = 0; i < ordered.length; i += 1) {
    const row = ordered[i];

    if (row === undefined) continue;

    const vin = input.extractVin(row);
    const stock = input.extractStock?.(row) ?? null;

    const vinConflict =
      vin !== null &&
      ((vinClaims.get(vin)?.size ?? 0) > 1 ||
        (input.rejectDuplicateVinEvenIfIdentical === true && (vinCounts.get(vin) ?? 0) > 1));

    const stockConflict =
      stock !== null &&
      ((stockClaims.get(stock)?.size ?? 0) > 1 ||
        (input.rejectDuplicateStockAcrossVins === true && (stockVins.get(stock)?.size ?? 0) > 1));

    if (vinConflict || stockConflict) {
      rejected.push({
        yardCode: input.yardCode,
        vin,
        reason: vinConflict ? "Conflicting duplicate VIN." : "Conflicting duplicate stock number.",
        context: stock !== null ? { stockNumber: stock } : undefined,
      });
      continue;
    }

    cars.push({
      yardCode: input.yardCode,
      identityKey: vin ?? stock ?? `row-${i}`,
      row,
    });
  }

  return { cars, rejected };
}
