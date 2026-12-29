import {
  PageBody,
  Region,
  VehicleResult,
  YardService,
  documentedOverride,
  inventoryVin,
  inventoryVinWithCheckDigit,
  normalizeCanonicalMake,
  type CensusVehicle,
  type IngestionSource,
  type PageKind,
  type PageRequest,
  type RawRowObservation,
  type ReadOutcome,
  type RejectedRowObservation,
  type SiteConfig,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";

export type UrgLimitsPreset = "default" | "urg-3500ms" | "urg-uncached-60s";

export type UrgVinValidation = "syntax" | "check-digit";

export type UrgDateFormat = "ymd" | "iso";

export type UrgFacilityScopeMode = "strict-var-block" | "all-vars" | "any-var";

export interface UrgYardSpec {
  readonly code: string;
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
  readonly initialMinimumCount: number;
}

export interface UrgTableRow {
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly row: string;
  readonly date: string;
  readonly vin: string;
  readonly stock: string;
  readonly freshSet: string;
  readonly imageCellHtml: string;
}

export interface UrgCardRow {
  readonly cardId: string | null;
  readonly stock: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly vin: string;
  readonly yardCode: string;
  readonly row: string;
  readonly setDate: string;
  readonly imageUrl: string | null;
}

export interface UrgEmittedTableRow {
  readonly yardCode: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly row: string;
  readonly date: string;
  readonly vin: string;
  readonly stock: string;
  readonly freshSet: boolean;
  readonly imageUrl: string | null;
  readonly maxYear: number;
  readonly detailsUrl: string | null;
}

export interface UrgEmittedCardRow {
  readonly yardCode: string;
  readonly cardId: string | null;
  readonly stock: string | null;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly vin: string;
  readonly row: string | null;
  readonly setDate: string;
  readonly imageUrl: string | null;
  readonly detailsUrl: string;
}

export const URG_TABLE_HEADERS = [
  "image",
  "year",
  "make",
  "model",
  "row",
  "date",
  "vin",
  "stock #",
  "fresh set",
] as const;

export const URG_INVENTORY_STATEMENT =
  "Some vehicles may not show parts available if we haven't parted them out yet.";

export const URG_NO_RESULTS_NOTICE = "No Results Found. Try Browsing Our Parts Or Search Again";

const DEFAULT_NAMED_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["nbsp", " "],
  ["quot", '"'],
  ["apos", "'"],
  ["lt", "<"],
  ["gt", ">"],
  ["raquo", "\u00bb"],
  ["laquo", "\u00ab"],
  ["ndash", "\u2013"],
  ["mdash", "\u2014"],
  ["hellip", "\u2026"],
  ["times", "\u00d7"],
  ["copy", "\u00a9"],
  ["rsquo", "\u2019"],
  ["lsquo", "\u2018"],
  ["rdquo", "\u201d"],
  ["ldquo", "\u201c"],
]);

const STRICT_TABLE_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["nbsp", " "],
  ["quot", '"'],
  ["apos", "'"],
  ["lt", "<"],
  ["gt", ">"],
  ["raquo", "\u00bb"],
  ["laquo", "\u00ab"],
  ["ndash", "\u2013"],
  ["mdash", "\u2014"],
]);

const DEFERRABLE_HTTP_STATUSES = [500, 502, 503, 504] as const;
const EWEPULLET_DEFERRABLE_STATUSES = [403, 500, 502, 503, 504] as const;
const MAX_URG_TIE_SEARCHES = 14;
const URG_MAX_MAKES = 100;
const URG_PLACEHOLDER_RE = /^(?:other|unknown|n\/?a|none|null|undefined|[-?]+|0+)$/iu;

export function buildUrgYardDefinition(source: IngestionSource, spec: UrgYardSpec): YardDefinition {
  const region = Region.fromAbbr(spec.state);

  if (region === null) {
    throw new Error(
      `Unknown US/CA region abbreviation "${spec.state}" for ${source}/${spec.code}.`,
    );
  }

  return {
    code: spec.code,
    name: spec.name,
    operator: spec.operator,
    address: spec.address,
    city: spec.city,
    state: region.abbr,
    stateName: region.name,
    postalCode: spec.postalCode,
    lat: spec.lat,
    lng: spec.lng,
    websiteUrl: spec.websiteUrl,
    phone: spec.phone,
    email: spec.email,
    service: YardService.resolve(source, spec.code),
    initialMinimumCount: spec.initialMinimumCount,
  };
}

export function buildUrgSiteConfig(baseUrl: string, limitsPreset: UrgLimitsPreset): SiteConfig {
  if (limitsPreset === "urg-uncached-60s") {
    return {
      baseUrl,
      platform: "urg-self-service",
      transport: "http",
      limits: {
        requestTimeoutMs: documentedOverride(
          60_000,
          "Uncached Cloudways URG self-service pages take 18-26s and can reach 60s.",
        ),
        spacingMs: documentedOverride(3_500, "URG self-service WordPress origin pacing gap."),
      },
    };
  }

  if (limitsPreset === "urg-3500ms") {
    return {
      baseUrl,
      platform: "urg-self-service",
      transport: "http",
      limits: {
        spacingMs: documentedOverride(3_500, "URG self-service WordPress origin pacing gap."),
      },
    };
  }

  return {
    baseUrl,
    platform: "urg-self-service",
    transport: "http",
  };
}

export function buildUrgPageRequest(input: {
  readonly key: string;
  readonly kind: PageKind;
  readonly url: string;
  readonly yardCode?: string | undefined;
  readonly slice?: PageRequest["slice"];
  readonly deferOn403?: boolean | undefined;
}): PageRequest {
  const deferrableStatuses =
    input.deferOn403 === true ? [...EWEPULLET_DEFERRABLE_STATUSES] : [...DEFERRABLE_HTTP_STATUSES];

  const req: PageRequest = {
    key: input.key,
    kind: input.kind,
    url: input.url,
    expectedMime: "text/html",
    followRedirects: false,
    deferrableStatuses,
    yardCode: input.yardCode,
    slice: input.slice,
  };

  return req;
}

/** Deterministic 64-bit hex fingerprint (two FNV-1a 32-bit lanes) for bounded page/record keys. */
export function urgFingerprint(value: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;

  for (let i = 0; i < value.length; i += 1) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((ch + i) & 0xffff), 0x85ebca6b) >>> 0;
  }

  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function stripUrgRawText(html: string): string {
  const clean = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");

  if (/<!--|<(?:script|style)\b/iu.test(clean)) {
    throw new Error("Unclosed URG inventory comment or raw-text element.");
  }

  return clean;
}

export function assertCompleteUrgHtml(raw: string, label: string): string {
  const clean = stripUrgRawText(raw);

  if (!/<\/html>\s*$/iu.test(clean)) {
    throw new Error(`${label} HTML is truncated (missing closing </html>).`);
  }

  return clean;
}

export function readUrgHtmlAttribute(tag: string, name: string): string | null {
  const target = name.toLowerCase();
  let found: string | null = null;
  let count = 0;

  for (const match of tag.matchAll(/([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu)) {
    if (match[1]?.toLowerCase() !== target) continue;
    count += 1;

    if (count > 1) {
      throw new Error(`Duplicate URG HTML attribute "${name}".`);
    }

    found = match[2] ?? match[3] ?? match[4] ?? "";
  }

  return found;
}

export function decodeUrgHtmlEntities(
  raw: string,
  options?: {
    readonly strict?: boolean | undefined;
    readonly namedEntities?: ReadonlyMap<string, string> | undefined;
  },
): string {
  const strict = options?.strict ?? true;
  const named = options?.namedEntities ?? (strict ? STRICT_TABLE_ENTITIES : DEFAULT_NAMED_ENTITIES);

  return raw.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, (entity: string, key: string) => {
    if (!key.startsWith("#")) {
      const mapped = named.get(key.toLowerCase());

      if (mapped === undefined) {
        if (strict) throw new Error(`Unsupported URG HTML entity ${entity}.`);

        return entity;
      }

      return mapped;
    }

    const isHex = key.slice(0, 2).toLowerCase() === "#x";
    const point = Number.parseInt(key.slice(isHex ? 2 : 1), isHex ? 16 : 10);

    if (
      !Number.isSafeInteger(point) ||
      point <= 0 ||
      point > 0x10ffff ||
      (point >= 0xd800 && point <= 0xdfff)
    ) {
      if (strict) throw new Error(`Invalid URG character reference ${entity}.`);

      return "";
    }

    return String.fromCodePoint(point);
  });
}

export function readUrgText(
  html: string,
  options?: {
    readonly strict?: boolean | undefined;
    readonly namedEntities?: ReadonlyMap<string, string> | undefined;
  },
): string {
  return decodeUrgHtmlEntities(html.replace(/<[^>]*>/gu, " "), options)
    .replace(/\s+/gu, " ")
    .trim();
}

export function readUrgDecodedAttr(
  tag: string,
  name: string,
  options?: {
    readonly strict?: boolean | undefined;
    readonly namedEntities?: ReadonlyMap<string, string> | undefined;
  },
): string | null {
  const raw = readUrgHtmlAttribute(tag, name);

  return raw === null ? null : readUrgText(raw, options);
}

export function hasUrgClass(tag: string, className: string): boolean {
  const cls = readUrgHtmlAttribute(tag, "class");

  return cls !== null && cls.split(/\s+/u).includes(className);
}

export function extractUrgBalancedDivs(
  html: string,
  className: string,
  label: string,
): readonly { readonly tag: string; readonly body: string }[] {
  const found: { readonly tag: string; readonly body: string }[] = [];

  for (const match of html.matchAll(/<div\b[^>]*>/giu)) {
    if (!hasUrgClass(match[0], className)) continue;
    const start = match.index + match[0].length;
    let depth = 1;
    let end: number | null = null;

    for (const tag of html.slice(start).matchAll(/<\/?div\b[^>]*>/giu)) {
      depth += tag[0].startsWith("</") ? -1 : 1;

      if (depth === 0) {
        end = start + tag.index;
        break;
      }
    }

    if (end === null) throw new Error(`Truncated ${label} <div class="${className}">.`);
    const body = html.slice(start, end);

    if ([...body.matchAll(/<div\b[^>]*>/giu)].some(([tag]) => hasUrgClass(tag, className))) {
      throw new Error(`Nested ${label} <div class="${className}">.`);
    }

    found.push({ tag: match[0], body });
  }

  return found;
}

export function verifyUrgFacilityScope(
  rawHtml: string,
  expectedUrgId: string,
  mode: UrgFacilityScopeMode,
  label: string,
): void {
  if (mode === "any-var") {
    const match = /\bvar\s+iisupullurgid\s*=\s*['"]([A-Z0-9,_-]+)['"]\s*;/iu.exec(rawHtml);

    if (match?.[1]?.toUpperCase() !== expectedUrgId.toUpperCase()) {
      throw new Error(`${label} missing expected iisupullurgid "${expectedUrgId}".`);
    }

    return;
  }

  if (mode === "all-vars") {
    const owners = [...rawHtml.matchAll(/\bvar\s+iisupullurgid\s*=\s*['"]([^'"]+)['"]/gu)];

    if (owners.length === 0 || owners.some((m) => m[1] !== expectedUrgId)) {
      throw new Error(`${label} iisupullurgid scope changed (expected "${expectedUrgId}").`);
    }

    return;
  }

  const uncommented = rawHtml.replace(/<!--[\s\S]*?-->/gu, "");

  const scopeScripts = [
    ...uncommented.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/giu),
  ].filter((m) => /\biisupullurgid\b/u.test(m[2] ?? ""));

  const script = scopeScripts[0];
  const scriptTag = script?.[1] ?? "";
  const scriptBody = script?.[2] ?? "";
  const inertStack: string[] = [];
  const prefix = stripUrgRawText(uncommented.slice(0, script?.index ?? 0));

  for (const m of prefix.matchAll(
    /<(\/?)(template|textarea|noscript|title|style|xmp|iframe|noembed|noframes|plaintext)\b[^>]*>/giu,
  )) {
    const tag = (m[2] ?? "").toLowerCase();

    if (m[1] && tag !== "plaintext") {
      if (inertStack.pop() !== tag) {
        throw new Error(`${label} facility scope appears in malformed inert HTML context.`);
      }
    } else {
      inertStack.push(tag);
    }
  }

  const declRe = /\bvar\s+([A-Za-z_$][\w$]*)\s*=\s*(?:'([^'\\\r\n]*)'|"([^"\\\r\n]*)")\s*;/gu;
  const scopes = [...scriptBody.matchAll(declRe)].filter((m) => m[1] === "iisupullurgid");
  const scriptType = readUrgDecodedAttr(scriptTag, "type");

  if (
    scopeScripts.length !== 1 ||
    inertStack.length !== 0 ||
    readUrgHtmlAttribute(scriptTag, "src") !== null ||
    readUrgHtmlAttribute(scriptTag, "nomodule") !== null ||
    (scriptType !== null &&
      scriptType !== "text/javascript" &&
      scriptType !== "application/javascript") ||
    scriptBody.replace(declRe, "").trim().length > 0 ||
    scopes.length !== 1 ||
    (scopes[0]?.[2] ?? scopes[0]?.[3]) !== expectedUrgId
  ) {
    throw new Error(`${label} inline iisupullurgid scope changed or is ambiguous.`);
  }
}

export function verifyUrgInventoryStatement(cleanHtml: string, label: string): void {
  const plain = cleanHtml
    .replace(/<[^>]*>/gu, " ")
    .replace(/&#0*39;|&apos;/giu, "'")
    .replace(/\s+/gu, " ");

  if (!plain.includes(URG_INVENTORY_STATEMENT)) {
    throw new Error(`${label} native parts inventory statement changed.`);
  }
}

export interface UrgSelectOption {
  readonly value: string | null;
  readonly label: string;
  readonly selected: boolean;
}

export function parseUrgSelectByClass(
  cleanHtml: string,
  className: string,
  label: string,
  strictEntities = true,
): readonly UrgSelectOption[] {
  const selects = [...cleanHtml.matchAll(/(<select\b[^>]*>)([\s\S]*?)<\/select\s*>/giu)].filter(
    (m) => hasUrgClass(m[1] ?? "", className),
  );

  if (selects.length !== 1) {
    throw new Error(`${label} <select class="${className}"> is missing or ambiguous.`);
  }

  const body = selects[0]?.[2] ?? "";

  return [...body.matchAll(/(<option\b[^>]*>)([\s\S]*?)<\/option\s*>/giu)].map((m) => {
    const tag = m[1] ?? "";
    const rawValue = readUrgHtmlAttribute(tag, "value");

    return {
      value: rawValue === null ? null : decodeUrgHtmlEntities(rawValue, { strict: strictEntities }),
      label: readUrgText(m[2] ?? "", { strict: strictEntities }),
      selected: readUrgHtmlAttribute(tag, "selected") !== null,
    };
  });
}

export function verifyUrgSearchForm(
  cleanHtml: string,
  expected: {
    readonly action: string;
    readonly fields: readonly (readonly [string, string])[];
    readonly allowMultipleIdentical?: boolean | undefined;
    readonly strictEntities?: boolean | undefined;
  },
  label: string,
): void {
  const forms = [...cleanHtml.matchAll(/(<form\b[^>]*>)([\s\S]*?)<\/form\s*>/giu)].filter((m) =>
    hasUrgClass(m[1] ?? "", "iis-upull-search-form"),
  );

  if (forms.length === 0 || (expected.allowMultipleIdentical !== true && forms.length !== 1)) {
    throw new Error(`${label} search form is missing or duplicated.`);
  }

  for (const form of forms) {
    const tag = form[1] ?? "";
    const body = form[2] ?? "";
    const method = readUrgHtmlAttribute(tag, "method")?.toLowerCase();
    const action = readUrgDecodedAttr(tag, "action", { strict: expected.strictEntities ?? true });

    if (method !== "get" || action !== expected.action) {
      throw new Error(`${label} search form action/method changed.`);
    }

    const inputs = [...body.matchAll(/<input\b[^>]*>/giu)];

    if (inputs.length !== expected.fields.length) {
      throw new Error(`${label} search form introduced an unverified selector.`);
    }

    for (const [name, expectedValue] of expected.fields) {
      const matches = inputs.filter(([t]) => readUrgHtmlAttribute(t, "name") === name);

      const val = readUrgDecodedAttr(matches[0]?.[0] ?? "", "value", {
        strict: expected.strictEntities ?? true,
      });

      if (matches.length !== 1 || val !== expectedValue) {
        throw new Error(`${label} search form field "${name}" mismatch.`);
      }
    }
  }
}

export interface UrgTableSections {
  readonly head: string;
  readonly body: string;
}

export function extractUrgTableSections(tableHtml: string): UrgTableSections {
  if (/<table\b/iu.test(tableHtml)) throw new Error("Nested URG inventory table.");
  const outside = tableHtml.replace(/<(thead|tbody)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");

  if (/<\/?(?:tr|td|th)\b/iu.test(outside)) {
    throw new Error("URG inventory cells outside <thead>/<tbody>.");
  }

  const readSection = (tag: "thead" | "tbody"): string => {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}\\s*>`, "giu");
    const matches = [...tableHtml.matchAll(re)];
    const content = matches[0]?.[1];
    const allTags = [...tableHtml.matchAll(new RegExp(`<\\/?${tag}\\b`, "giu"))];

    if (matches.length !== 1 || content === undefined || allTags.length !== 2) {
      throw new Error(`Expected one complete URG inventory <${tag}>.`);
    }

    return content;
  };

  return { head: readSection("thead"), body: readSection("tbody") };
}

export function parseUrgTable(
  cleanHtml: string,
  options: {
    readonly label: string;
    readonly minRows: number;
    readonly maxRows: number;
    readonly checkBootstrapTableAttrs?: boolean | undefined;
    readonly requireFirstCellTh?: boolean | undefined;
    readonly strictEntities?: boolean | undefined;
    readonly tolerateOptionalEntityErrors?: boolean | undefined;
  },
): readonly UrgTableRow[] {
  const openings = [...cleanHtml.matchAll(/<table\b[^>]*>/giu)].filter(([tag]) =>
    hasUrgClass(tag, "IISUpullTable"),
  );

  const tables = [...cleanHtml.matchAll(/(<table\b[^>]*>)([\s\S]*?)<\/table\s*>/giu)].filter((m) =>
    hasUrgClass(m[1] ?? "", "IISUpullTable"),
  );

  const table = tables[0];

  if (openings.length !== 1 || tables.length !== 1 || !table?.[1] || table[2] === undefined) {
    throw new Error(`${options.label} complete IISUpullTable is missing or ambiguous.`);
  }

  if (options.checkBootstrapTableAttrs === true) {
    const tag = table[1];

    const allowedData = new Set([
      "data-toggle",
      "data-search",
      "data-pagination",
      "data-side-pagination",
    ]);

    const dataAttrs = [...tag.matchAll(/\b(data-[\w-]+)(?=\s|=|>)/giu)];

    if (
      dataAttrs.some((m) => !allowedData.has((m[1] ?? "").toLowerCase())) ||
      readUrgHtmlAttribute(tag, "data-toggle") !== "table" ||
      readUrgHtmlAttribute(tag, "data-pagination") !== "true" ||
      ![null, "client"].includes(readUrgHtmlAttribute(tag, "data-side-pagination"))
    ) {
      throw new Error(`${options.label} table introduced an unverified remote data source.`);
    }
  }

  const strict = options.strictEntities ?? true;
  const { head, body } = extractUrgTableSections(table[2]);
  const headingRow = /^\s*<tr\b[^>]*>([\s\S]*?)<\/tr\s*>\s*$/iu.exec(head)?.[1] ?? "";
  const headings = [...headingRow.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th\s*>/giu)];
  const parsedHeaders = headings.map((m) => readUrgText(m[1] ?? "", { strict }).toLowerCase());

  if (
    parsedHeaders.length !== URG_TABLE_HEADERS.length ||
    URG_TABLE_HEADERS.some((expected, idx) => parsedHeaders[idx] !== expected) ||
    headingRow.replace(/<th\b[^>]*>[\s\S]*?<\/th\s*>/giu, "").trim().length > 0
  ) {
    throw new Error(`${options.label} native inventory table headers changed.`);
  }

  const rowMatches = [...body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/giu)];
  const trTagCount = [...body.matchAll(/<\/?tr\b/giu)].length;

  if (
    rowMatches.length < options.minRows ||
    rowMatches.length > options.maxRows ||
    rowMatches.length * 2 !== trTagCount ||
    /<\/?(?:td|th)\b/iu.test(body.replace(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/giu, ""))
  ) {
    throw new Error(
      `${options.label} table row count (${rowMatches.length}) outside [${options.minRows}, ${options.maxRows}] or truncated.`,
    );
  }

  const readCell = (rawCell: string, optional: boolean): string => {
    if (!optional || options.tolerateOptionalEntityErrors !== true) {
      return readUrgText(rawCell, { strict });
    }

    try {
      return readUrgText(rawCell, { strict });
    } catch {
      return "";
    }
  };

  return rowMatches.map((m): UrgTableRow => {
    const rowHtml = m[1] ?? "";
    const cells = [...rowHtml.matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1\s*>/giu)];
    const cellTagCount = [...rowHtml.matchAll(/<\/?(?:th|td)\b/giu)].length;

    if (
      cells.length !== URG_TABLE_HEADERS.length ||
      cellTagCount !== URG_TABLE_HEADERS.length * 2 ||
      /\b(?:colspan|rowspan)\s*=/iu.test(rowHtml) ||
      cells.some(
        (cell, idx) =>
          (options.requireFirstCellTh === true &&
            cell[1]?.toLowerCase() !== (idx === 0 ? "th" : "td")) ||
          /<\/?(?:tr|td|th)\b/iu.test(cell[2] ?? ""),
      ) ||
      rowHtml.replace(/<(th|td)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "").trim().length > 0
    ) {
      throw new Error(`${options.label} donor row does not contain 9 complete native cells.`);
    }

    return {
      imageCellHtml: cells[0]?.[2] ?? "",
      year: readCell(cells[1]?.[2] ?? "", false),
      make: readCell(cells[2]?.[2] ?? "", false),
      model: readCell(cells[3]?.[2] ?? "", false),
      row: readCell(cells[4]?.[2] ?? "", true),
      date: readCell(cells[5]?.[2] ?? "", true),
      vin: readCell(cells[6]?.[2] ?? "", false),
      stock: readCell(cells[7]?.[2] ?? "", true),
      freshSet: readCell(cells[8]?.[2] ?? "", true),
    };
  });
}

export interface UrgPaginationResult {
  readonly lastPage: number;
  readonly nextUrl: string | null;
}

export function parseUrgPaginationNavs(
  cleanHtml: string,
  options: {
    readonly label: string;
    readonly origin: string;
    readonly expectedPage: number;
    readonly maxPages: number;
    readonly requireTwoNavs?: boolean | undefined;
    readonly allowMissingOnSingleShortPage?:
      | { readonly rowCount: number; readonly pageSize: number }
      | undefined;
    readonly allowEllipsis?: boolean | undefined;
    readonly requirePreviousLink?: boolean | undefined;
    readonly parsePageFromUrl: (
      href: string,
    ) => { readonly page: number; readonly canonicalUrl: string } | null;
    readonly strictEntities?: boolean | undefined;
  },
): UrgPaginationResult {
  const navs = [...cleanHtml.matchAll(/(<nav\b[^>]*>)([\s\S]*?)<\/nav\s*>/giu)].filter((m) =>
    hasUrgClass(m[1] ?? "", "iis-upull-pagination-wrapper"),
  );

  if (navs.length === 0) {
    const shortOk = options.allowMissingOnSingleShortPage;

    if (
      shortOk !== undefined &&
      options.expectedPage === 1 &&
      shortOk.rowCount > 0 &&
      shortOk.rowCount < shortOk.pageSize
    ) {
      return { lastPage: 1, nextUrl: null };
    }

    throw new Error(`${options.label} pagination controls are missing.`);
  }

  if (options.requireTwoNavs === true && navs.length !== 2) {
    throw new Error(`${options.label} must publish two agreeing pagination controls.`);
  }

  const strict = options.strictEntities ?? true;
  let lastPage = 0;
  let nextUrl: string | null = null;
  let firstSignature: string | null = null;

  for (const nav of navs) {
    const body = nav[2] ?? "";
    const items = [...body.matchAll(/(<li\b[^>]*>)([\s\S]*?)<\/li\s*>/giu)];

    const links = items.flatMap((li) => {
      const anchors = [...(li[2] ?? "").matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a\s*>/giu)];

      if (anchors.length === 0) {
        if (
          options.allowEllipsis === true &&
          /<span\b[^>]*>\s*(?:&hellip;|\u2026)\s*<\/span>/iu.test(li[2] ?? "")
        ) {
          return [];
        }

        throw new Error(`${options.label} pagination item lacks anchor.`);
      }

      if (anchors.length !== 1) {
        throw new Error(`${options.label} pagination item contains multiple anchors.`);
      }

      const anchor = anchors[0];
      const href = readUrgDecodedAttr(anchor?.[1] ?? "", "href", { strict });
      const resolved = href ? URL.parse(href, options.origin)?.href : null;
      const parsed = resolved ? options.parsePageFromUrl(resolved) : null;

      if (parsed === null) {
        throw new Error(`${options.label} pagination contains an unsupported or foreign link.`);
      }

      return [
        {
          label: readUrgText(anchor?.[2] ?? "", { strict }),
          page: parsed.page,
          url: parsed.canonicalUrl,
          active: hasUrgClass(li[1] ?? "", "active"),
        },
      ];
    });

    const sig = JSON.stringify(links);

    if (firstSignature !== null && firstSignature !== sig) {
      throw new Error(`${options.label} duplicated pagination controls disagree.`);
    }

    firstSignature = sig;

    const numbered = links.filter((l) => /^\d+$/u.test(l.label));
    const active = links.filter((l) => l.active);
    const next = links.filter((l) => /^next\b/iu.test(l.label));
    const previous = links.filter((l) => /previous$/iu.test(l.label));
    const maxNum = numbered.reduce((acc, l) => Math.max(acc, l.page), 0);

    const sequentialOk =
      options.allowEllipsis === true
        ? numbered[0]?.page === 1 &&
          numbered.some((l) => l.page === options.expectedPage) &&
          numbered.every((l, idx) => idx === 0 || l.page > (numbered[idx - 1]?.page ?? 0)) &&
          (numbered.every((l, idx) => l.page === idx + 1) ||
            /<span\b[^>]*>\s*(?:&hellip;|\u2026)\s*<\/span>/iu.test(body))
        : numbered.length === maxNum &&
          numbered.every((l, idx) => l.page === idx + 1 && l.label === String(idx + 1));

    const prevOk =
      options.requirePreviousLink === true
        ? previous.length === (options.expectedPage > 1 ? 1 : 0) &&
          (previous[0] === undefined || previous[0].page === options.expectedPage - 1) &&
          links.length === numbered.length + next.length + previous.length
        : true;

    if (
      numbered.length === 0 ||
      maxNum < options.expectedPage ||
      maxNum > options.maxPages ||
      numbered.some((l) => Number(l.label) !== l.page) ||
      !sequentialOk ||
      active.length !== 1 ||
      active[0]?.page !== options.expectedPage ||
      active[0]?.label !== String(options.expectedPage) ||
      next.length !== (options.expectedPage < maxNum ? 1 : 0) ||
      (next[0] !== undefined && next[0].page !== options.expectedPage + 1) ||
      !prevOk
    ) {
      throw new Error(
        `${options.label} pagination active page, continuation, or terminal evidence changed.`,
      );
    }

    lastPage = maxNum;
    nextUrl = next[0]?.url ?? null;
  }

  return { lastPage, nextUrl };
}

export function parseUrgDate(raw: string, format: UrgDateFormat): string | null {
  const trimmed = raw.trim();

  if (!/^\d{4}-\d{2}-\d{2}$/u.test(trimmed)) return null;
  const parsed = new Date(`${trimmed}T00:00:00.000Z`);

  if (
    !Number.isFinite(parsed.getTime()) ||
    parsed.getUTCFullYear() < 1886 ||
    parsed.getUTCFullYear() > 2100 ||
    parsed.toISOString().slice(0, 10) !== trimmed
  ) {
    return null;
  }

  return format === "ymd" ? trimmed : parsed.toISOString();
}

export function urgOptionalText(raw: string, maxLength = 100): string | null {
  const trimmed = raw.trim();

  if (trimmed.length === 0 || trimmed.length > maxLength || URG_PLACEHOLDER_RE.test(trimmed)) {
    return null;
  }

  return trimmed;
}

export function urgValidVin(
  rawVin: string,
  rawYear: string,
  mode: UrgVinValidation,
): string | null {
  const vin =
    mode === "check-digit"
      ? inventoryVinWithCheckDigit(rawVin, rawYear)
      : inventoryVin(rawVin, rawYear);

  return vin === null || /^([A-Z0-9])\1+$/u.test(vin) ? null : vin;
}

export function urgCacheBustUrl(rawUrl: string, nonce: string): string {
  const url = new URL(rawUrl);
  const trailing = new Set(["pagenum", "search"]);
  const entries = [...url.searchParams.entries()].filter(([k]) => k !== "cb");

  url.search = new URLSearchParams([
    ...entries.filter(([k]) => !trailing.has(k)),
    ["cb", nonce],
    ...entries.filter(([k]) => trailing.has(k)),
  ]).toString();

  return url.href;
}

export function urgStripCacheBust(rawUrl: string): string {
  const url = new URL(rawUrl);
  url.searchParams.delete("cb");

  return url.href;
}

// ---------------------------------------------------------------------------
// 1. Single-Yard Paginated Table Platform (alln1, grandpajohns, ewepullet)
// ---------------------------------------------------------------------------

type PendingTableTie = {
  readonly date: string;
  readonly repeats: number;
  readonly shownKeys: readonly string[];
};

export type UrgPaginatedTableState = {
  readonly lastPage: number | null;
  readonly boundaryDate: string | null;
  readonly boundaryOrdered: boolean;
  readonly boundaryRepeats: number;
  readonly boundaryKeys: readonly string[];
  readonly pendingTies: readonly PendingTableTie[];
};

const INITIAL_PAGINATED_TABLE_STATE: UrgPaginatedTableState = {
  lastPage: null,
  boundaryDate: null,
  boundaryOrdered: true,
  boundaryRepeats: 0,
  boundaryKeys: [],
  pendingTies: [],
};

export interface UrgPaginatedTableConfig {
  readonly source: IngestionSource;
  readonly origin: string;
  readonly yard: UrgYardSpec;
  readonly urgId: string;
  readonly facilityScopeMode: UrgFacilityScopeMode;
  readonly limitsPreset: UrgLimitsPreset;
  readonly pageSize: number;
  readonly maxPages: number;
  readonly pageUrl: (page: number) => string;
  readonly parsePageNumberFromUrl: (
    rawUrl: string,
    nonce: string | null,
  ) => { readonly page: number; readonly canonicalUrl: string } | null;
  readonly ownerGuard?:
    | {
        readonly url: string;
        readonly verify: (rawHtml: string, cleanHtml: string) => boolean;
        readonly failureDetail: string;
      }
    | undefined;
  readonly cacheBust?: boolean | undefined;
  readonly deferOn403?: boolean | undefined;
  readonly requireInventoryStatement?: boolean | undefined;
  readonly verifySearchForm?: boolean | undefined;
  readonly checkBootstrapTableAttrs?: boolean | undefined;
  readonly requireFirstCellTh?: boolean | undefined;
  readonly requireTwoPaginationNavs?: boolean | undefined;
  readonly allowMissingPaginationOnShortPage1?: boolean | undefined;
  readonly requirePreviousLink?: boolean | undefined;
  readonly strictEntities?: boolean | undefined;
  readonly setDateTieRecovery?:
    | {
        readonly searchUrl: (date: string) => string;
        readonly maxTieSearches: number;
      }
    | undefined;
  readonly vinValidation: UrgVinValidation;
  readonly dateFormat: UrgDateFormat;
  readonly quarantinePositions?: readonly string[] | undefined;
  readonly detectIntraPageVinConflicts?: boolean | undefined;
  readonly sortWithinPage?: boolean | undefined;
  readonly includeSourceMake?: boolean | undefined;
  readonly maxYearRule?: "2100" | "current-plus-one" | undefined;
  readonly parsePhoto: (cellHtml: string, stock: string) => string | null;
  readonly parseStock: (raw: string) => string | null;
  readonly parseRow: (raw: string) => string | null;
  readonly detailsUrl: (vin: string) => string;
}

function buildTableRowFingerprint(row: UrgTableRow, imageUrl: string | null): string {
  return urgFingerprint(
    JSON.stringify([
      row.year,
      row.make,
      row.model,
      row.row,
      row.date,
      row.vin,
      row.stock,
      row.freshSet,
      imageUrl,
    ]),
  );
}

function verifyCacheBustResponse(body: PageBody, pageUrl: string, label: string): string {
  const nonce = URL.parse(pageUrl)?.searchParams.get("cb") ?? null;

  if (nonce === null || nonce.length === 0) {
    throw new Error(`${label} cache-busted request missing cb nonce.`);
  }

  if (
    PageBody.isServedFromCache(body.cache) ||
    (body.cache.ageSeconds !== null && body.cache.ageSeconds > 0)
  ) {
    throw new Error(
      `${label} returned cached response (cf=${String(body.cache.cfCacheStatus)}, age=${String(body.cache.ageSeconds)}) despite cb nonce.`,
    );
  }

  return nonce;
}

function sortEwepulletStyleRows(
  rows: readonly UrgEmittedTableRow[],
): readonly UrgEmittedTableRow[] {
  return [...rows].sort((a, b) => {
    const da = parseUrgDate(a.date, "ymd") ?? "";
    const db = parseUrgDate(b.date, "ymd") ?? "";

    if (da !== db) return db.localeCompare(da);

    if (a.freshSet !== b.freshSet) return a.freshSet ? -1 : 1;
    const ia = a.imageUrl !== null ? 1 : 0;
    const ib = b.imageUrl !== null ? 1 : 0;

    if (ia !== ib) return ib - ia;

    if (a.stock !== b.stock) return a.stock.localeCompare(b.stock);

    return a.row.localeCompare(b.row);
  });
}

export function createUrgPaginatedTableSource(
  config: UrgPaginatedTableConfig,
): SourceDefinition<UrgEmittedTableRow, UrgPaginatedTableState> {
  const yard = buildUrgYardDefinition(config.source, config.yard);
  const label = `${config.source} (${yard.code})`;
  const quarantineSet = new Set(config.quarantinePositions ?? []);

  const makePageReq = (pageNum: number, fetchedAt: number | null): PageRequest => {
    const base = config.pageUrl(pageNum);

    const url =
      config.cacheBust === true
        ? urgCacheBustUrl(base, `${(fetchedAt ?? Date.now()).toString(36)}p${pageNum}`)
        : base;

    return buildUrgPageRequest({
      key: `${config.source}:page:${pageNum}`,
      kind: "listing",
      url,
      yardCode: yard.code,
      deferOn403: config.deferOn403,
    });
  };

  const makeSearchReq = (date: string, fetchedAt: number): PageRequest => {
    const base = config.setDateTieRecovery?.searchUrl(date) ?? "";

    const url =
      config.cacheBust === true
        ? urgCacheBustUrl(base, `${fetchedAt.toString(36)}s${date.replaceAll("-", "")}`)
        : base;

    return buildUrgPageRequest({
      key: `${config.source}:search:${date}`,
      kind: "directory",
      url,
      yardCode: yard.code,
      deferOn403: config.deferOn403,
    });
  };

  const emitTableRows = (rows: readonly UrgTableRow[], fetchedAt: number) => {
    const maxYear =
      config.maxYearRule === "current-plus-one" ? new Date(fetchedAt).getUTCFullYear() + 1 : 2100;

    let mapped: readonly UrgEmittedTableRow[] = rows.map((r) => ({
      yardCode: yard.code,
      year: r.year,
      make: r.make,
      model: r.model,
      row: r.row,
      date: r.date,
      vin: r.vin,
      stock: r.stock,
      freshSet: /fresh\s*set/iu.test(r.freshSet),
      imageUrl: config.parsePhoto(r.imageCellHtml, r.stock),
      maxYear,
      detailsUrl: null,
    }));

    if (config.sortWithinPage === true) {
      mapped = sortEwepulletStyleRows(mapped);
    }

    const conflictVins = new Set<string>();

    if (config.detectIntraPageVinConflicts === true) {
      const claims = new Map<string, Set<string>>();

      for (const r of mapped) {
        const vin = urgValidVin(r.vin, r.year, config.vinValidation);

        if (vin === null) continue;
        const set = claims.get(vin) ?? new Set<string>();

        set.add(
          JSON.stringify([
            r.year.trim(),
            normalizeCanonicalMake(r.make).toUpperCase(),
            r.model.trim().toUpperCase(),
          ]),
        );
        claims.set(vin, set);
      }

      for (const [vin, set] of claims) {
        if (set.size > 1) conflictVins.add(vin);
      }
    }

    const cars: RawRowObservation<UrgEmittedTableRow>[] = [];
    const rejected: RejectedRowObservation[] = [];

    for (let idx = 0; idx < mapped.length; idx += 1) {
      const r = mapped[idx];

      if (r === undefined) continue;
      const vin = urgValidVin(r.vin, r.year, config.vinValidation);

      if (vin !== null && conflictVins.has(vin)) {
        rejected.push({
          yardCode: yard.code,
          vin,
          reason: "Conflicting duplicate VIN on page.",
          context: {
            stockNumber: config.parseStock(r.stock),
            partialVin: r.vin || null,
            year: /^\d{4}$/u.test(r.year.trim()) ? Number(r.year.trim()) : null,
            make: r.make.trim() || null,
            model: r.model.trim() || null,
          },
        });
        continue;
      }

      cars.push({
        yardCode: yard.code,
        identityKey: vin ?? `${r.stock || "row"}-${idx}`,
        row: r,
      });
    }

    return { cars, rejected };
  };

  return {
    source: config.source,
    yards: { kind: "static", yards: [yard] },
    site: buildUrgSiteConfig(config.origin, config.limitsPreset),
    start: () => ({
      pages:
        config.ownerGuard !== undefined
          ? [
              buildUrgPageRequest({
                key: `${config.source}:owner`,
                kind: "owner-guard",
                url: config.ownerGuard.url,
                yardCode: yard.code,
                deferOn403: config.deferOn403,
              }),
            ]
          : [makePageReq(1, null)],
      initialState: INITIAL_PAGINATED_TABLE_STATE,
    }),
    read(page, body, { state }) {
      const raw = PageBody.readText(body);
      const clean = assertCompleteUrgHtml(raw, label);

      if (page.kind === "owner-guard") {
        if (config.ownerGuard === undefined || !config.ownerGuard.verify(raw, clean)) {
          return {
            yardGuardFailure: {
              yardCode: yard.code,
              reason: "owner-or-config-changed",
              detail:
                config.ownerGuard?.failureDetail ?? `${label} physical yard ownership changed.`,
            },
          };
        }

        return { next: [makePageReq(1, body.fetchedAt)], state };
      }

      const nonce =
        config.cacheBust === true ? verifyCacheBustResponse(body, page.url, label) : null;

      verifyUrgFacilityScope(raw, config.urgId, config.facilityScopeMode, label);

      if (config.requireInventoryStatement === true) {
        verifyUrgInventoryStatement(clean, label);
      }

      const searchPrefix = `${config.source}:search:`;

      if (page.key.startsWith(searchPrefix)) {
        const tieDate = page.key.slice(searchPrefix.length);

        if (parseUrgDate(tieDate, "ymd") !== tieDate) {
          throw new Error(`${label} invalid Set Date search key "${tieDate}".`);
        }

        if (config.verifySearchForm === true) {
          const fields: [string, string][] = [
            ["k", "1"],
            ["view", "table"],
            ["search", tieDate],
          ];

          if (nonce !== null) fields.push(["cb", nonce]);
          verifyUrgSearchForm(
            clean,
            { action: "/inventory/ANY/ANY/", fields, strictEntities: config.strictEntities },
            label,
          );
        }

        const hasPaginationNav = [...clean.matchAll(/<nav\b([^>]*)>/giu)].some((m) =>
          hasUrgClass(m[1] ?? "", "iis-upull-pagination-wrapper"),
        );

        if (hasPaginationNav || /[?&](?:amp;|#0*38;)?pagenum=/iu.test(clean)) {
          throw new Error(
            `${label} Set Date search for ${tieDate} published pagination; completeness unproven.`,
          );
        }

        const rows = parseUrgTable(clean, {
          label: `${label} search ${tieDate}`,
          minRows: 1,
          maxRows: config.pageSize - 1,
          checkBootstrapTableAttrs: config.checkBootstrapTableAttrs,
          requireFirstCellTh: config.requireFirstCellTh,
          strictEntities: config.strictEntities,
        });

        if (rows.some((r) => r.date !== tieDate)) {
          throw new Error(
            `${label} Set Date search for ${tieDate} returned rows from another date.`,
          );
        }

        const tie = state.pendingTies.find((t) => t.date === tieDate);

        if (tie === undefined) {
          throw new Error(`${label} unexpected Set Date search for "${tieDate}".`);
        }

        const rowFps = rows.map((r) =>
          buildTableRowFingerprint(r, config.parsePhoto(r.imageCellHtml, r.stock)),
        );

        const listed = new Set(rowFps);
        const shown = new Set(tie.shownKeys);
        const missing = tie.shownKeys.filter((fp) => !listed.has(fp)).length;
        const hiddenRows = rows.filter((_, i) => !shown.has(rowFps[i] ?? ""));

        if (listed.size !== rowFps.length || missing > 0 || hiddenRows.length !== tie.repeats) {
          throw new Error(
            `${label} Set Date search for ${tieDate} found ${hiddenRows.length} hidden donors (expected ${tie.repeats}, missing ${missing}); inventory drifted.`,
          );
        }

        const remainingTies = state.pendingTies.filter((t) => t.date !== tieDate);
        const emitted = emitTableRows(hiddenRows, body.fetchedAt);

        return {
          cars: emitted.cars,
          rejected: emitted.rejected,
          state: { ...state, pendingTies: remainingTies },
        };
      }

      const pagePrefix = `${config.source}:page:`;
      const pageNum = Number(page.key.slice(pagePrefix.length));

      if (!Number.isSafeInteger(pageNum) || pageNum < 1 || pageNum > config.maxPages) {
        throw new Error(`${label} invalid page key "${page.key}".`);
      }

      if (config.verifySearchForm === true) {
        const fields: [string, string][] = [
          ["k", "1"],
          ["view", "table"],
          ["search", ""],
        ];

        if (nonce !== null) fields.push(["cb", nonce]);
        verifyUrgSearchForm(
          clean,
          { action: "/inventory/ANY/ANY/", fields, strictEntities: config.strictEntities },
          label,
        );
      }

      // Parse rows first with upper bound so we can verify pagination against row count,
      // then enforce full-page requirement for every non-terminal page.
      const rows = parseUrgTable(clean, {
        label: `${label} page ${pageNum}`,
        minRows: 1,
        maxRows: config.pageSize,
        checkBootstrapTableAttrs: config.checkBootstrapTableAttrs,
        requireFirstCellTh: config.requireFirstCellTh,
        strictEntities: config.strictEntities,
      });

      const paging = parseUrgPaginationNavs(clean, {
        label: `${label} page ${pageNum}`,
        origin: config.origin,
        expectedPage: pageNum,
        maxPages: config.maxPages,
        requireTwoNavs: config.requireTwoPaginationNavs,
        allowMissingOnSingleShortPage:
          config.allowMissingPaginationOnShortPage1 === true
            ? { rowCount: rows.length, pageSize: config.pageSize }
            : undefined,
        requirePreviousLink: config.requirePreviousLink,
        strictEntities: config.strictEntities,
        parsePageFromUrl: (href) => config.parsePageNumberFromUrl(href, nonce),
      });

      if (state.lastPage !== null && state.lastPage !== paging.lastPage) {
        throw new Error(
          `${label} lastPage drifted from ${state.lastPage} to ${paging.lastPage} on page ${pageNum}.`,
        );
      }

      if (pageNum < paging.lastPage && rows.length < config.pageSize) {
        throw new Error(
          `${label} page ${pageNum} of ${paging.lastPage} returned short row count ${rows.length} (< ${config.pageSize}).`,
        );
      }

      let rowsToEmit: readonly UrgTableRow[] = rows;
      let nextState: UrgPaginatedTableState = { ...state, lastPage: paging.lastPage };

      if (config.setDateTieRecovery !== undefined) {
        const prevBoundaryDate = state.boundaryDate;
        const prevBoundarySet = new Set(state.boundaryKeys);
        let curDate = state.boundaryDate;
        let curOrdered = state.boundaryOrdered;
        let curRepeats = state.boundaryRepeats;
        let curKeys = [...state.boundaryKeys];
        const ties = [...state.pendingTies];
        const firstDateOnPage = rows[0]?.date ?? null;
        const repeatedHere = new Set<string>();
        const pageUnique: UrgTableRow[] = [];

        for (const r of rows) {
          const validDate = parseUrgDate(r.date, "ymd");

          if (curDate === null) {
            if (validDate === null) {
              curOrdered = false;
            } else {
              curDate = validDate;
              curRepeats = 0;
              curKeys = [];
            }
          } else if (curOrdered && validDate !== curDate) {
            if (validDate === null || validDate > curDate) {
              if (curRepeats > 0 || ties.length > 0) {
                throw new Error(
                  `${label} repeated donors at a Set Date tie but is no longer ordered by Set Date.`,
                );
              }

              curOrdered = false;
              curKeys = [];
              curRepeats = 0;
            } else {
              if (curRepeats > 0) {
                ties.push({ date: curDate, repeats: curRepeats, shownKeys: curKeys });
              }

              curDate = validDate;
              curRepeats = 0;
              curKeys = [];
            }
          }

          const fp = buildTableRowFingerprint(r, config.parsePhoto(r.imageCellHtml, r.stock));

          if (
            pageNum >= 2 &&
            curOrdered &&
            prevBoundaryDate !== null &&
            validDate === prevBoundaryDate &&
            r.date === firstDateOnPage &&
            prevBoundarySet.has(fp) &&
            !repeatedHere.has(fp)
          ) {
            repeatedHere.add(fp);
            curRepeats += 1;
            continue;
          }

          if (curOrdered) curKeys.push(fp);
          pageUnique.push(r);
        }

        const finalTies =
          paging.nextUrl === null && curOrdered && curDate !== null && curRepeats > 0
            ? [...ties, { date: curDate, repeats: curRepeats, shownKeys: curKeys }]
            : ties;

        if (finalTies.length > config.setDateTieRecovery.maxTieSearches) {
          throw new Error(
            `${label} split ${finalTies.length} Set Date ties (max ${config.setDateTieRecovery.maxTieSearches}).`,
          );
        }

        rowsToEmit = pageUnique;
        nextState = {
          lastPage: paging.lastPage,
          boundaryDate: paging.nextUrl === null ? null : curDate,
          boundaryOrdered: curOrdered,
          boundaryRepeats: paging.nextUrl === null ? 0 : curRepeats,
          boundaryKeys: paging.nextUrl === null ? [] : curKeys,
          pendingTies: finalTies,
        };
      }

      const emitted = emitTableRows(rowsToEmit, body.fetchedAt);
      const next: PageRequest[] = [];

      if (paging.nextUrl !== null) {
        next.push(makePageReq(pageNum + 1, body.fetchedAt));
      } else if (config.setDateTieRecovery !== undefined) {
        for (const tie of nextState.pendingTies) {
          next.push(makeSearchReq(tie.date, body.fetchedAt));
        }
      }

      return {
        cars: emitted.cars,
        rejected: emitted.rejected,
        next: next.length > 0 ? next : undefined,
        state: nextState,
      };
    },
    toVehicle(r, yardDef) {
      const vin = urgValidVin(r.vin, r.year, config.vinValidation);
      const posTrimmed = r.row.trim();
      const stockNumber = config.parseStock(r.stock);
      const yearNum = /^\d{4}$/u.test(r.year.trim()) ? Number(r.year.trim()) : null;
      const make = normalizeCanonicalMake(r.make);
      const model = urgOptionalText(r.model, 200);

      const ctx = {
        stockNumber,
        partialVin: r.vin || null,
        year: yearNum,
        make: make || null,
        model,
      };

      if (quarantineSet.has(posTrimmed)) {
        return VehicleResult.rejected(
          `Quarantined position "${posTrimmed}".`,
          vin ?? undefined,
          ctx,
        );
      }

      if (
        vin === null ||
        yearNum === null ||
        !Number.isSafeInteger(yearNum) ||
        yearNum < 1886 ||
        yearNum > r.maxYear ||
        urgOptionalText(make, 200) === null ||
        !/[A-Z]/iu.test(make) ||
        model === null
      ) {
        return VehicleResult.rejected(
          vin === null ? "Invalid VIN." : "Incomplete required YMM.",
          vin ?? undefined,
          ctx,
        );
      }

      const vehicle: CensusVehicle = {
        source: config.source,
        vin,
        year: yearNum,
        make,
        model,
        sourceMake: config.includeSourceMake === true ? r.make.trim() || null : undefined,
        color: null,
        stockNumber,
        imageUrl: r.imageUrl,
        availableDate: parseUrgDate(r.date, config.dateFormat),
        locationCode: yardDef.code,
        locationName: yardDef.name,
        locationCity: yardDef.city,
        state: yardDef.stateName,
        stateAbbr: yardDef.state,
        lat: yardDef.lat ?? config.yard.lat,
        lng: yardDef.lng ?? config.yard.lng,
        section: null,
        row: config.parseRow(r.row),
        space: null,
        detailsUrl: r.detailsUrl ?? config.detailsUrl(vin),
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      };

      return VehicleResult.accepted(vehicle);
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Multi-Yard Paginated Table Platform (upullitwa)
// ---------------------------------------------------------------------------

export type UrgMultiYardTableState = {
  readonly lastPageByYard: Readonly<Record<string, number>>;
  readonly fingerprintsByYard: Readonly<Record<string, readonly string[]>>;
};

const INITIAL_MULTI_YARD_TABLE_STATE: UrgMultiYardTableState = {
  lastPageByYard: {},
  fingerprintsByYard: {},
};

export interface UrgMultiYardTableConfig {
  readonly source: IngestionSource;
  readonly origin: string;
  readonly yards: readonly UrgYardSpec[];
  readonly limitsPreset: UrgLimitsPreset;
  readonly maxRowsPerPage: number;
  readonly maxPagesPerYard: number;
  readonly directoryUrl: string;
  readonly yardPageUrl: (yardCode: string, page: number) => string;
  readonly yardIdPattern: RegExp;
  readonly parsePageFromUrl: (
    rawUrl: string,
    yardCode: string,
  ) => { readonly page: number; readonly canonicalUrl: string } | null;
  readonly parsePhoto: (cellHtml: string, baseUrl: string) => string | null;
  readonly detailsUrl: (yardCode: string, vin: string) => string;
  readonly minYear: number;
}

export function createUrgMultiYardTableSource(
  config: UrgMultiYardTableConfig,
): SourceDefinition<UrgEmittedTableRow, UrgMultiYardTableState> {
  const yards = config.yards.map((spec) => buildUrgYardDefinition(config.source, spec));
  const yardByCode = new Map(yards.map((y) => [y.code, y] as const));

  const verifyLocationSelector = (
    cleanHtml: string,
    expectedYardId: string,
    label: string,
  ): readonly string[] => {
    const options = parseUrgSelectByClass(cleanHtml, "upullsimpleLocation", label, true);
    const ids: string[] = [];
    const selected: string[] = [];

    for (const opt of options) {
      if (opt.value === null || opt.value.length === 0) continue;

      if (opt.selected) selected.push(opt.value);

      if (opt.value === "ANY") continue;

      if (!config.yardIdPattern.test(opt.value) || ids.includes(opt.value)) {
        throw new Error(`${label} invalid or duplicate yard ID "${opt.value}".`);
      }

      ids.push(opt.value);
    }

    if (
      ids.length === 0 ||
      ids.length > 32 ||
      (expectedYardId !== "ANY" && (selected.length !== 1 || selected[0] !== expectedYardId))
    ) {
      throw new Error(
        `${label} yard selector did not confirm "${expectedYardId}"; filter may have been ignored.`,
      );
    }

    for (const known of yards) {
      if (!ids.includes(known.code)) {
        throw new Error(`${label} yard selector lost known yard "${known.code}".`);
      }
    }

    return ids.sort();
  };

  return {
    source: config.source,
    yards: { kind: "static", yards },
    site: buildUrgSiteConfig(config.origin, config.limitsPreset),
    start: () => ({
      pages: [
        buildUrgPageRequest({
          key: `${config.source}:directory`,
          kind: "directory",
          url: config.directoryUrl,
        }),
      ],
      initialState: INITIAL_MULTI_YARD_TABLE_STATE,
    }),
    read(page, body, { state }) {
      const raw = PageBody.readText(body);
      const clean = assertCompleteUrgHtml(raw, `${config.source}:${page.key}`);

      if (page.kind === "directory") {
        const discoveredIds = verifyLocationSelector(clean, "ANY", `${config.source} directory`);

        // Validate table and pagination structure on the directory page too.
        parseUrgTable(clean, {
          label: `${config.source} directory`,
          minRows: 1,
          maxRows: config.maxRowsPerPage,
          strictEntities: true,
        });

        parseUrgPaginationNavs(clean, {
          label: `${config.source} directory`,
          origin: config.origin,
          expectedPage: 1,
          maxPages: config.maxPagesPerYard - 1,
          allowEllipsis: true,
          strictEntities: true,
          parsePageFromUrl: (href) => config.parsePageFromUrl(href, "ANY"),
        });

        const next = discoveredIds
          .filter((id) => yardByCode.has(id))
          .map((id) =>
            buildUrgPageRequest({
              key: `${config.source}:yard:${id}:page:1`,
              kind: "listing",
              url: config.yardPageUrl(id, 1),
              yardCode: id,
            }),
          );

        return { next, state };
      }

      const match = /^[^:]+:yard:([^:]+):page:(\d+)$/u.exec(page.key);
      const yardCode = match?.[1] ?? "";
      const pageNum = Number(match?.[2] ?? "0");

      if (!yardByCode.has(yardCode) || !Number.isSafeInteger(pageNum) || pageNum < 1) {
        throw new Error(`${config.source} invalid yard page key "${page.key}".`);
      }

      const label = `${config.source} yard ${yardCode} page ${pageNum}`;
      verifyLocationSelector(clean, yardCode, label);

      const rows = parseUrgTable(clean, {
        label,
        minRows: 1,
        maxRows: config.maxRowsPerPage,
        strictEntities: true,
      });

      const paging = parseUrgPaginationNavs(clean, {
        label,
        origin: config.origin,
        expectedPage: pageNum,
        maxPages: config.maxPagesPerYard - 1,
        allowEllipsis: true,
        strictEntities: true,
        parsePageFromUrl: (href) => config.parsePageFromUrl(href, yardCode),
      });

      const prevLastPage = state.lastPageByYard[yardCode];

      if (prevLastPage !== undefined && prevLastPage !== paging.lastPage) {
        throw new Error(`${label} lastPage drifted from ${prevLastPage} to ${paging.lastPage}.`);
      }

      const fp = urgFingerprint(JSON.stringify(rows.map((r) => [r.vin, r.stock]).sort()));

      const prevFps = state.fingerprintsByYard[yardCode] ?? [];

      if (prevFps.includes(fp)) {
        throw new Error(`${label} repeated an earlier page fingerprint.`);
      }

      const maxYear = new Date(body.fetchedAt).getUTCFullYear() + 1;

      const cars: RawRowObservation<UrgEmittedTableRow>[] = rows.map((r, idx) => ({
        yardCode,
        identityKey: inventoryVin(r.vin, r.year) ?? `${yardCode}-${pageNum}-${idx}`,
        row: {
          yardCode,
          year: r.year,
          make: r.make,
          model: r.model,
          row: r.row,
          date: r.date,
          vin: r.vin,
          stock: r.stock,
          freshSet: false,
          imageUrl: config.parsePhoto(r.imageCellHtml, config.yardPageUrl(yardCode, 1)),
          maxYear,
          detailsUrl: null,
        },
      }));

      const nextState: UrgMultiYardTableState = {
        lastPageByYard: { ...state.lastPageByYard, [yardCode]: paging.lastPage },
        fingerprintsByYard: { ...state.fingerprintsByYard, [yardCode]: [...prevFps, fp] },
      };

      const next: PageRequest[] =
        paging.nextUrl !== null
          ? [
              buildUrgPageRequest({
                key: `${config.source}:yard:${yardCode}:page:${pageNum + 1}`,
                kind: "listing",
                url: paging.nextUrl,
                yardCode,
              }),
            ]
          : [];

      return {
        cars,
        next: next.length > 0 ? next : undefined,
        state: nextState,
      };
    },
    toVehicle(r, yardDef) {
      const vin = inventoryVin(r.vin, r.year);
      const yearNum = /^\d{4}$/u.test(r.year) ? Number(r.year) : null;
      const makeRaw = r.make.trim();
      const model = r.model.trim();

      if (
        vin === null ||
        yearNum === null ||
        yearNum < config.minYear ||
        yearNum > r.maxYear ||
        makeRaw.length === 0 ||
        model.length === 0
      ) {
        return VehicleResult.rejected("Incomplete or invalid vehicle metadata.", vin ?? undefined, {
          stockNumber: r.stock || null,
          partialVin: r.vin || null,
          year: yearNum,
          make: makeRaw || null,
          model: model || null,
        });
      }

      const fallbackYard = config.yards.find((y) => y.code === yardDef.code);

      return VehicleResult.accepted({
        source: config.source,
        vin,
        year: yearNum,
        make: normalizeCanonicalMake(makeRaw),
        model,
        color: null,
        stockNumber: r.stock || null,
        imageUrl: r.imageUrl,
        availableDate: parseUrgDate(r.date, "iso"),
        locationCode: yardDef.code,
        locationName: yardDef.name,
        locationCity: yardDef.city,
        state: yardDef.stateName,
        stateAbbr: yardDef.state,
        lat: yardDef.lat ?? fallbackYard?.lat ?? 0,
        lng: yardDef.lng ?? fallbackYard?.lng ?? 0,
        section: null,
        row: r.row || null,
        space: null,
        detailsUrl: config.detailsUrl(yardDef.code, vin),
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Multi-Yard Per-Make Table Platform (midway)
// ---------------------------------------------------------------------------

export type UrgMultiYardMakeState = {
  readonly openingRowsByYard: Readonly<Record<string, number>>;
};

const INITIAL_MULTI_YARD_MAKE_STATE: UrgMultiYardMakeState = {
  openingRowsByYard: {},
};

export interface UrgMultiYardMakeYardSpec extends UrgYardSpec {
  readonly selectorLabel: string;
}

export interface UrgMultiYardMakeConfig {
  readonly source: IngestionSource;
  readonly origin: string;
  readonly yards: readonly UrgMultiYardMakeYardSpec[];
  readonly limitsPreset: UrgLimitsPreset;
  readonly hardRowCap: number;
  readonly makeControlPattern: RegExp;
  readonly encodeMakePath: (make: string) => string;
  readonly yardBroadUrl: (yardCode: string) => string;
  readonly yardMakeUrl: (yardCode: string, make: string) => string;
  readonly ownerGuard: {
    readonly url: string;
    readonly verify: (rawHtml: string, cleanHtml: string) => boolean;
    readonly failureDetail: string;
  };
  readonly parsePhoto: (cellHtml: string) => string | null;
  readonly parseStock: (raw: string) => string | null;
  readonly parseRow: (raw: string) => string | null;
  readonly isMissingDescription: (raw: string) => boolean;
}

export function createUrgMultiYardMakeSource(
  config: UrgMultiYardMakeConfig,
): SourceDefinition<UrgEmittedTableRow, UrgMultiYardMakeState> {
  const yards = config.yards.map((spec) => buildUrgYardDefinition(config.source, spec));
  const specByCode = new Map(config.yards.map((s) => [s.code, s] as const));

  const verifyScope = (
    cleanHtml: string,
    yardCode: string,
    make: string | undefined,
    empty: boolean,
  ): void => {
    const spec = specByCode.get(yardCode);

    if (spec === undefined) {
      throw new Error(`${config.source} unknown yard "${yardCode}".`);
    }

    const label = `${config.source} yard ${yardCode}`;
    const options = parseUrgSelectByClass(cleanHtml, "upullsimpleLocation", label, true);
    const selected = options.filter((o) => o.selected);

    if (
      selected.length !== 1 ||
      selected[0]?.value !== yardCode ||
      selected[0]?.label !== spec.selectorLabel
    ) {
      throw new Error(`${label} ignored or changed selected physical yard.`);
    }

    if (empty) return;

    const expectedAction =
      make !== undefined
        ? new URL(config.yardMakeUrl(yardCode, make)).pathname
        : "/inventory/ANY/ANY/";

    verifyUrgSearchForm(
      cleanHtml,
      {
        action: expectedAction,
        fields: [
          ["k", "1"],
          ["id", yardCode],
          ["view", "table"],
          ["search", ""],
        ],
        strictEntities: true,
      },
      label,
    );
  };

  const verifyClientSideTableContract = (rawHtml: string, cleanHtml: string, label: string) => {
    for (const [tag] of cleanHtml.matchAll(/<a\b[^>]*>/giu)) {
      const href = readUrgHtmlAttribute(tag, "href");

      const url =
        href === null ? null : URL.parse(readUrgText(href, { strict: true }), config.origin);

      if (
        url?.origin === config.origin &&
        url.pathname.startsWith("/inventory/") &&
        ["page", "paged", "offset", "cursor", "limit"].some((k) => url.searchParams.has(k))
      ) {
        throw new Error(`${label} introduced an unverified pagination continuation.`);
      }
    }

    const scripts = [
      ...rawHtml
        .replace(/<!--[\s\S]*?-->/gu, "")
        .matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/giu),
    ];

    if (
      scripts.some((m) =>
        /IISUpullTable|bootstrapTable|sidePagination|serverSide/iu.test(m[1] ?? ""),
      ) ||
      !rawHtml.includes("bootstrap-table@1.21.4/dist/bootstrap-table.min.js")
    ) {
      throw new Error(`${label} inline bootstrap-table contract changed.`);
    }
  };

  return {
    source: config.source,
    yards: { kind: "static", yards },
    site: buildUrgSiteConfig(config.origin, config.limitsPreset),
    start: () => ({
      pages: [
        buildUrgPageRequest({
          key: `${config.source}:owner`,
          kind: "owner-guard",
          url: config.ownerGuard.url,
        }),
      ],
      initialState: INITIAL_MULTI_YARD_MAKE_STATE,
    }),
    read(page, body, { state }) {
      const raw = PageBody.readText(body);
      const clean = assertCompleteUrgHtml(raw, `${config.source}:${page.key}`);

      if (page.kind === "owner-guard") {
        if (!config.ownerGuard.verify(raw, clean)) {
          return {
            yardGuardFailure: {
              yardCode: "",
              reason: "owner-or-config-changed",
              detail: config.ownerGuard.failureDetail,
            },
          };
        }

        return {
          next: config.yards.map((y) =>
            buildUrgPageRequest({
              key: `${config.source}:yard:${y.code}:directory`,
              kind: "directory",
              url: config.yardBroadUrl(y.code),
              yardCode: y.code,
            }),
          ),
          state,
        };
      }

      if (page.kind === "directory") {
        const yardCode = page.yardCode ?? "";
        const label = `${config.source} yard ${yardCode} directory`;

        verifyUrgInventoryStatement(clean, label);
        verifyScope(clean, yardCode, undefined, false);
        verifyClientSideTableContract(raw, clean, label);

        const witnessRows = parseUrgTable(clean, {
          label,
          minRows: 1,
          maxRows: 10_000,
          checkBootstrapTableAttrs: true,
          requireFirstCellTh: true,
          strictEntities: true,
          tolerateOptionalEntityErrors: true,
        });

        const makeOptions = parseUrgSelectByClass(clean, "upullsimpleMake", label, true);

        const values = makeOptions.map((o) => o.value).filter((v): v is string => v !== null);

        if (!values.includes("ANY")) {
          throw new Error(`${label} make directory lost its unfiltered ANY choice.`);
        }

        const makes = [...new Set(values.filter((v) => v !== "ANY"))];

        if (
          makes.length === 0 ||
          makes.length > URG_MAX_MAKES ||
          makes.some((mk) => !config.makeControlPattern.test(mk))
        ) {
          throw new Error(`${label} make directory contains unsupported controls.`);
        }

        return {
          next: makes.map((make) =>
            buildUrgPageRequest({
              key: `${config.source}:yard:${yardCode}:make:${make}`,
              kind: "listing",
              url: config.yardMakeUrl(yardCode, make),
              yardCode,
              slice: { key: `make:${make}`, make },
            }),
          ),
          state: {
            openingRowsByYard: { ...state.openingRowsByYard, [yardCode]: witnessRows.length },
          },
        };
      }

      const yardCode = page.yardCode ?? "";
      const make = page.slice?.make;

      if (!specByCode.has(yardCode) || make === undefined) {
        throw new Error(`${config.source} invalid make slice page "${page.key}".`);
      }

      const label = `${config.source} yard ${yardCode} make ${make}`;

      if (clean.includes(URG_NO_RESULTS_NOTICE)) {
        verifyScope(clean, yardCode, make, true);

        const scripts = [...raw.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/giu)]
          .map((m) => m[1] ?? "")
          .join("\n");

        const setMakes = [...scripts.matchAll(/\bvar\s+setMake\s*=\s*"([^"]+)"/gu)].map(
          (m) => m[1],
        );

        const setModels = [...scripts.matchAll(/\bvar\s+setModel\s*=\s*"([^"]+)"/gu)].map(
          (m) => m[1],
        );

        const urgIds = [...scripts.matchAll(/\bvar\s+urgID\s*=\s*"([^"]+)"/gu)].map((m) => m[1]);

        if (
          setMakes.length !== 1 ||
          setMakes[0] !== config.encodeMakePath(make) ||
          setModels.length !== 1 ||
          setModels[0] !== "ANY" ||
          urgIds.length === 0 ||
          urgIds.some((id) => id !== yardCode) ||
          /IISUpullTable/u.test(clean)
        ) {
          throw new Error(`${label} empty response does not prove its selected make and yard.`);
        }

        return { empty: { kind: "confirmed-empty" }, state };
      }

      verifyUrgInventoryStatement(clean, label);
      verifyScope(clean, yardCode, make, false);
      verifyClientSideTableContract(raw, clean, label);

      const openingRows = state.openingRowsByYard[yardCode];

      if (openingRows === undefined || openingRows < 1) {
        throw new Error(`${label} missing opening row bound for yard ${yardCode}.`);
      }

      const rows = parseUrgTable(clean, {
        label,
        minRows: 0,
        maxRows: Math.min(config.hardRowCap, openingRows) - 1,
        checkBootstrapTableAttrs: true,
        requireFirstCellTh: true,
        strictEntities: true,
        tolerateOptionalEntityErrors: true,
      });

      if (rows.length === 0) {
        return { empty: { kind: "confirmed-empty" }, state };
      }

      if (rows.some((r) => r.make !== make)) {
        throw new Error(`${label} returned rows for a different make.`);
      }

      const cars: RawRowObservation<UrgEmittedTableRow>[] = rows.map((r, idx) => ({
        yardCode,
        identityKey: inventoryVin(r.vin, r.year) ?? `${yardCode}-${make}-${idx}`,
        row: {
          yardCode,
          year: r.year,
          make: r.make,
          model: r.model,
          row: r.row,
          date: r.date,
          vin: r.vin,
          stock: r.stock,
          freshSet: false,
          imageUrl: config.parsePhoto(r.imageCellHtml),
          maxYear: 2100,
          detailsUrl: config.yardBroadUrl(yardCode),
        },
      }));

      return { cars, state };
    },
    toVehicle(r, yardDef) {
      const vin = inventoryVin(r.vin, r.year);
      const yearNum = /^\d{4}$/u.test(r.year) ? Number(r.year) : null;
      const make = normalizeCanonicalMake(r.make);
      const model = r.model.trim();
      const stockNumber = config.parseStock(r.stock);

      if (
        vin === null ||
        yearNum === null ||
        yearNum < 1886 ||
        yearNum > 2100 ||
        !/[A-Z]/iu.test(make) ||
        config.isMissingDescription(make) ||
        config.isMissingDescription(model)
      ) {
        return VehicleResult.rejected(
          "Incomplete required Midway donor fields.",
          vin ?? undefined,
          {
            stockNumber,
            partialVin: r.vin || null,
            year: yearNum,
            make: make || null,
            model: model || null,
          },
        );
      }

      const fallbackYard = specByCode.get(yardDef.code);

      return VehicleResult.accepted({
        source: config.source,
        vin,
        year: yearNum,
        make,
        model,
        color: null,
        stockNumber,
        imageUrl: r.imageUrl,
        availableDate: parseUrgDate(r.date, "iso"),
        locationCode: yardDef.code,
        locationName: yardDef.name,
        locationCity: yardDef.city,
        state: yardDef.stateName,
        stateAbbr: yardDef.state,
        lat: yardDef.lat ?? fallbackYard?.lat ?? 0,
        lng: yardDef.lng ?? fallbackYard?.lng ?? 0,
        section: null,
        row: config.parseRow(r.row),
        space: null,
        detailsUrl: r.detailsUrl ?? config.yardBroadUrl(yardDef.code),
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Combined Multi-Yard Paginated Card Layout with Escalating Tie Recovery
//    (pickapartva)
// ---------------------------------------------------------------------------

type PendingCardSearchStep = {
  readonly id: string;
  readonly make: string;
};

type PendingCardTie = {
  readonly date: string;
  readonly slots: number;
  readonly shownKeys: readonly string[];
  readonly hiddenKeys: readonly string[];
  readonly pending: readonly PendingCardSearchStep[];
};

export type UrgPaginatedCardsState = {
  readonly lastPage: number | null;
  readonly pageFingerprints: readonly string[];
  readonly lastDate: string | null;
  readonly ordered: boolean;
  readonly currentDate: string | null;
  readonly currentDateKeys: readonly string[];
  readonly currentDateRepeats: number;
  readonly pendingTies: readonly PendingCardTie[];
};

const INITIAL_PAGINATED_CARDS_STATE: UrgPaginatedCardsState = {
  lastPage: null,
  pageFingerprints: [],
  lastDate: null,
  ordered: true,
  currentDate: null,
  currentDateKeys: [],
  currentDateRepeats: 0,
  pendingTies: [],
};

export interface UrgPaginatedCardsYardSpec extends UrgYardSpec {
  readonly locationLabel: string;
}

export interface UrgPaginatedCardsConfig {
  readonly source: IngestionSource;
  readonly origin: string;
  readonly yards: readonly UrgPaginatedCardsYardSpec[];
  readonly combinedUrgId: string;
  readonly limitsPreset: UrgLimitsPreset;
  readonly pageSize: number;
  readonly maxPages: number;
  readonly catalogPageUrl: (page: number) => string;
  readonly parseCatalogPageUrl: (
    rawUrl: string,
  ) => { readonly page: number; readonly canonicalUrl: string } | null;
  readonly encodeMakePath: (make: string) => string;
  readonly makePattern: RegExp;
  readonly makeGroup: (make: string) => readonly string[];
  readonly searchUrl: (date: string, id: string, make: string) => string;
  readonly verifyOwnerAndScope: (
    cleanHtml: string,
    rawHtml: string,
    search: string,
    id: string,
    make: string,
  ) => boolean;
  readonly parseStock: (raw: string) => string | null;
  readonly parsePhoto: (
    rawUrl: string | null,
    yardCode: string,
    stock: string | null,
  ) => string | null;
  readonly parseRow: (raw: string) => string | null;
  readonly isUsableText: (raw: string) => boolean;
  readonly fallbackMergedDetailsUrl: string;
}

function cardIdentityKey(card: UrgCardRow): string {
  return `${card.stock}\x1f${card.vin.trim().toUpperCase()}\x1f${card.setDate}`;
}

function parseCardPagination(
  cleanHtml: string,
  expectedPage: number,
  maxPages: number,
  parsePageUrl: (raw: string) => { readonly page: number; readonly canonicalUrl: string } | null,
  label: string,
): UrgPaginationResult {
  const groups = [...cleanHtml.matchAll(/(<ul\b[^>]*>)([\s\S]*?)<\/ul\s*>/giu)].filter((m) =>
    hasUrgClass(m[1] ?? "", "pagination"),
  );

  if (groups.length === 0) {
    throw new Error(`${label} explicit pagination list is missing.`);
  }

  let firstSig: string | null = null;
  let lastPage = 0;
  let nextUrl: string | null = null;

  for (const group of groups) {
    const items = [...(group[2] ?? "").matchAll(/(<li\b[^>]*>)([\s\S]*?)<\/li\s*>/giu)];

    const links = items.flatMap((li) =>
      [...(li[2] ?? "").matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a\s*>/giu)].map((a) => {
        const href = readUrgDecodedAttr(a[1] ?? "", "href", { strict: false });
        const parsed = href !== null ? parsePageUrl(href) : null;

        if (parsed === null) {
          throw new Error(`${label} pagination has a foreign or filtered URL.`);
        }

        return {
          url: parsed.canonicalUrl,
          label: readUrgText(a[2] ?? "", { strict: false }),
          active: hasUrgClass(li[1] ?? "", "active"),
          number: parsed.page,
        };
      }),
    );

    const active = links.filter((l) => l.active);
    const maxNum = links.reduce((acc, l) => Math.max(acc, l.number), 0);
    const next = links.filter((l) => l.label === "Next \u00bb");
    const prev = links.filter((l) => l.label === "\u00ab Previous");

    if (
      active.length !== 1 ||
      active[0]?.number !== expectedPage ||
      active[0]?.label !== String(expectedPage) ||
      maxNum < expectedPage ||
      maxNum > maxPages ||
      (expectedPage < maxNum
        ? next.length !== 1 || next[0]?.number !== expectedPage + 1
        : next.length !== 0) ||
      (expectedPage > 1
        ? prev.length !== 1 || prev[0]?.number !== expectedPage - 1
        : prev.length !== 0) ||
      links.some((l) => !["Next \u00bb", "\u00ab Previous", String(l.number)].includes(l.label))
    ) {
      throw new Error(`${label} current page, continuation, or terminal controls changed.`);
    }

    const sig = JSON.stringify(links);

    if (firstSig !== null && firstSig !== sig) {
      throw new Error(`${label} duplicated pagination controls disagree.`);
    }

    firstSig = sig;
    lastPage = maxNum;
    nextUrl = next[0]?.url ?? null;
  }

  return { lastPage, nextUrl };
}

function parseCardMakes(cleanHtml: string, label: string): readonly string[] {
  const options = parseUrgSelectByClass(cleanHtml, "upullsimpleMake", label, false);
  const selected = options.filter((o) => o.selected);
  const effective = selected[0] ?? options[0];

  const unfiltered =
    effective?.value === "ANY" ||
    (effective?.value === null && effective.label === "Choose Make...");

  if (
    !unfiltered ||
    selected.length > 1 ||
    selected.some((o) => o.value !== "ANY") ||
    options.some((o) => o.value !== null && o.value !== o.label) ||
    !options.some((o) => o.value === "ANY")
  ) {
    throw new Error(`${label} make selector has a narrowed or changed scope.`);
  }

  return options.map((o) => o.label).filter((v) => v !== "ANY" && v !== "Choose Make...");
}

function parseCardDivs(
  cleanHtml: string,
  makes: readonly string[],
  config: UrgPaginatedCardsConfig,
  label: string,
): readonly UrgCardRow[] {
  const cards = extractUrgBalancedDivs(cleanHtml, "card-price", label);
  const detailsCount = extractUrgBalancedDivs(cleanHtml, "car-details-uPull", label).length;

  if (detailsCount !== cards.length) {
    throw new Error(`${label} unmatched donor card detail containers.`);
  }

  const yardCodeByLabel = new Map(config.yards.map((y) => [y.locationLabel, y.code] as const));
  const makesByLen = [...makes].sort((a, b) => b.length - a.length);

  const allowedKeys = new Set([
    "Stock",
    "Year",
    "Make/Model",
    "Vin",
    "Location",
    "Row",
    "Set Date",
  ]);

  const seenCardIds = new Set<string>();

  return cards.map((card): UrgCardRow => {
    const details = extractUrgBalancedDivs(card.body, "car-details-uPull", label);
    const body = details[0]?.body;

    if (details.length !== 1 || body === undefined) {
      throw new Error(`${label} card has missing or repeated donor details.`);
    }

    const fields = new Map<string, string>();

    for (const m of body.matchAll(/<b\b[^>]*>([\s\S]*?)<\/b\s*>/giu)) {
      const key = readUrgText(m[1] ?? "", { strict: false }).replace(/[ :]+$/gu, "");
      const tail = body.slice(m.index + m[0].length);
      const valMatch = /^([^<]*)<br\s*\/?>/iu.exec(tail);

      if (!allowedKeys.has(key) || fields.has(key) || valMatch?.[1] === undefined) {
        throw new Error(`${label} donor field contract is malformed or duplicated.`);
      }

      fields.set(key, readUrgText(valMatch[1], { strict: false }));
    }

    if (!["Year", "Make/Model", "Vin", "Location"].every((k) => fields.has(k))) {
      throw new Error(`${label} donor required field label is missing.`);
    }

    const location = fields.get("Location") ?? "";
    const yardCode = yardCodeByLabel.get(location);

    if (yardCode === undefined) {
      throw new Error(`${label} donor has unknown physical yard "${location}".`);
    }

    const stock = fields.get("Stock") ?? "";
    const cardId = readUrgHtmlAttribute(card.tag, "id");

    if (config.parseStock(stock) !== null && stock !== cardId) {
      throw new Error(`${label} stock/card binding changed.`);
    }

    if (cardId !== null && cardId.length > 0) {
      if (seenCardIds.has(cardId)) {
        throw new Error(`${label} repeated card id "${cardId}" within one page.`);
      }

      seenCardIds.add(cardId);
    }

    const combined = fields.get("Make/Model") ?? "";

    const make =
      makesByLen.find((mk) => combined.startsWith(`${mk} `)) ??
      (combined.includes(" ") ? (combined.split(" ")[0] ?? "") : combined);

    const model = combined.slice(make.length).trim();

    let imageUrl: string | null = null;

    for (const imgDiv of extractUrgBalancedDivs(card.body, "card-img", label)) {
      if (readUrgHtmlAttribute(imgDiv.tag, "data-vstock-no") !== stock) continue;

      for (const [aTag] of imgDiv.body.matchAll(/<a\b[^>]*>/giu)) {
        if (readUrgHtmlAttribute(aTag, "data-lightbox") !== stock) continue;
        const rawHref = readUrgHtmlAttribute(aTag, "href");

        const resolved =
          rawHref === null
            ? null
            : (URL.parse(decodeUrgHtmlEntities(rawHref, { strict: false }), config.origin)?.href ??
              null);

        imageUrl = config.parsePhoto(resolved, yardCode, config.parseStock(stock));
      }
    }

    return {
      cardId,
      stock,
      year: fields.get("Year") ?? "",
      make,
      model,
      vin: fields.get("Vin") ?? "",
      yardCode,
      row: fields.get("Row") ?? "",
      setDate: fields.get("Set Date") ?? "",
      imageUrl,
    };
  });
}

function terminalUnsetProcessingStart(
  records: readonly UrgCardRow[],
  prevPageLastDate: string | null,
): number {
  if (records.length === 0) return 0;
  const tailDate = records[records.length - 1]?.setDate ?? "";
  let tailStart = records.length;

  while (tailStart > 0) {
    const candidate = records[tailStart - 1];

    if (
      candidate === undefined ||
      candidate.row.trim().toUpperCase() !== "PROCESSING" ||
      candidate.setDate !== tailDate
    ) {
      break;
    }

    tailStart -= 1;
  }

  if (tailStart === records.length) return records.length;

  const predecessorDate =
    tailStart > 0 ? (records[tailStart - 1]?.setDate ?? null) : prevPageLastDate;

  if (predecessorDate === null || tailDate <= predecessorDate) return records.length;

  return tailStart;
}

function mergeSamePageCardRows(
  rows: readonly UrgEmittedCardRow[],
  fallbackDetailsUrl: string,
  label: string,
): readonly UrgEmittedCardRow[] {
  const out: UrgEmittedCardRow[] = [];
  const indexByVin = new Map<string, number>();

  for (const row of rows) {
    const vin = inventoryVin(row.vin, row.year);

    if (vin === null) {
      out.push(row);
      continue;
    }

    const existingIdx = indexByVin.get(vin);

    if (existingIdx === undefined) {
      indexByVin.set(vin, out.length);
      out.push(row);
      continue;
    }

    const prev = out[existingIdx];

    if (prev === undefined) continue;

    if (
      prev.year !== row.year ||
      normalizeCanonicalMake(prev.make).toUpperCase() !==
        normalizeCanonicalMake(row.make).toUpperCase() ||
      prev.model.trim().toUpperCase() !== row.model.trim().toUpperCase() ||
      prev.yardCode !== row.yardCode
    ) {
      throw new Error(`${label} repeated VIN ${vin} has conflicting required identity or yard.`);
    }

    out[existingIdx] = {
      ...prev,
      stock: prev.stock === row.stock ? prev.stock : null,
      imageUrl: prev.imageUrl === row.imageUrl ? prev.imageUrl : null,
      setDate: prev.setDate === row.setDate ? prev.setDate : "",
      row: prev.row === row.row ? prev.row : null,
      detailsUrl: prev.stock === row.stock ? prev.detailsUrl : fallbackDetailsUrl,
    };
  }

  return out;
}

export function createUrgPaginatedCardsSource(
  config: UrgPaginatedCardsConfig,
): SourceDefinition<UrgEmittedCardRow, UrgPaginatedCardsState> {
  const yards = config.yards.map((s) => buildUrgYardDefinition(config.source, s));
  const specByCode = new Map(config.yards.map((s) => [s.code, s] as const));
  const yardCodes = config.yards.map((s) => s.code);

  const makeSearchPageReq = (date: string, step: PendingCardSearchStep): PageRequest =>
    buildUrgPageRequest({
      key: `${config.source}:search:${date}:${step.id}:${step.make}`,
      kind: "directory",
      url: config.searchUrl(date, step.id, step.make),
    });

  const nextPendingSearchReq = (ties: readonly PendingCardTie[]): readonly PageRequest[] => {
    for (const tie of ties) {
      const step = tie.pending[0];

      if (step !== undefined) return [makeSearchPageReq(tie.date, step)];
    }

    return [];
  };

  const toEmittedCard = (card: UrgCardRow, baseDetailsUrl: string): UrgEmittedCardRow => ({
    yardCode: card.yardCode,
    cardId: card.cardId,
    stock: config.parseStock(card.stock),
    year: card.year,
    make: card.make,
    model: card.model,
    vin: card.vin,
    row: config.parseRow(card.row),
    setDate: card.setDate,
    imageUrl: card.imageUrl,
    detailsUrl: baseDetailsUrl + (card.cardId ? `#${encodeURIComponent(card.cardId)}` : ""),
  });

  return {
    source: config.source,
    yards: { kind: "static", yards },
    site: buildUrgSiteConfig(config.origin, config.limitsPreset),
    start: () => ({
      pages: [
        buildUrgPageRequest({
          key: `${config.source}:page:1`,
          kind: "listing",
          url: config.catalogPageUrl(1),
        }),
      ],
      initialState: INITIAL_PAGINATED_CARDS_STATE,
    }),
    read(page, body, { state }): ReadOutcome<UrgEmittedCardRow, UrgPaginatedCardsState> {
      const raw = PageBody.readText(body);
      const clean = assertCompleteUrgHtml(raw, `${config.source}:${page.key}`);

      const searchPrefix = `${config.source}:search:`;

      if (page.key.startsWith(searchPrefix)) {
        const parts = page.key.slice(searchPrefix.length).split(":");
        const date = parts[0] ?? "";
        const id = parts[1] ?? "";
        const make = parts.slice(2).join(":");
        const label = `${config.source} search ${date} ${id} ${make}`;
        const tieIndex = state.pendingTies.findIndex((t) => t.date === date);
        const tie = state.pendingTies[tieIndex];
        const expectedStep = tie?.pending[0];

        if (
          tie === undefined ||
          expectedStep === undefined ||
          expectedStep.id !== id ||
          expectedStep.make !== make
        ) {
          throw new Error(`${label} does not match next pending tie recovery step.`);
        }

        const isEmpty = config.verifyOwnerAndScope(clean, raw, date, id, make);
        const makes = parseCardMakes(clean, label);
        const restSteps = tie.pending.slice(1);
        let cards: readonly UrgCardRow[] = [];
        let capped = false;

        if (isEmpty) {
          const foundCards = extractUrgBalancedDivs(clean, "card-price", label);

          if (
            foundCards.length > 0 ||
            [...clean.matchAll(/<ul\b[^>]*>/giu)].some(([t]) => hasUrgClass(t, "pagination"))
          ) {
            throw new Error(`${label} reported no results but listed cards or pagination.`);
          }
        } else {
          const toolbars = extractUrgBalancedDivs(clean, "iis-upull-toolbar-pagination", label);

          if (
            toolbars.length === 0 ||
            toolbars.some((t) => t.body.trim().length > 0) ||
            [...clean.matchAll(/<ul\b[^>]*>/giu)].some(([t]) => hasUrgClass(t, "pagination"))
          ) {
            throw new Error(`${label} published pagination on a Set Date search.`);
          }

          const allCards = parseCardDivs(clean, makes, config, label);

          if (allCards.length < 1 || allCards.length > config.pageSize) {
            throw new Error(
              `${label} returned ${allCards.length} cards (expected 1..${config.pageSize}).`,
            );
          }

          if (allCards.some((c) => c.setDate !== date)) {
            throw new Error(`${label} returned cards set on another date.`);
          }

          if (id !== "ANY" && allCards.some((c) => c.yardCode !== id)) {
            throw new Error(`${label} returned cards outside yard ${id}.`);
          }

          const allowedMakes = make === "ANY" ? null : config.makeGroup(make);

          if (allowedMakes !== null && allCards.some((c) => !allowedMakes.includes(c.make))) {
            throw new Error(`${label} ignored selected make "${make}".`);
          }

          capped = allCards.length === config.pageSize;
          cards = make === "ANY" ? allCards : allCards.filter((c) => c.make === make);
        }

        const known = new Set([...tie.shownKeys, ...tie.hiddenKeys]);
        const onPage = new Set<string>();
        const newlyFoundCards: UrgCardRow[] = [];
        const newHiddenKeys: string[] = [];

        for (const c of cards) {
          const key = cardIdentityKey(c);

          if (onPage.has(key)) {
            throw new Error(`${label} listed duplicate card "${c.stock}".`);
          }

          onPage.add(key);

          if (known.has(key)) continue;
          known.add(key);
          newlyFoundCards.push(c);
          newHiddenKeys.push(key);
        }

        const allHiddenKeys = [...tie.hiddenKeys, ...newHiddenKeys];

        if (allHiddenKeys.length > tie.slots) {
          throw new Error(
            `${label} found ${allHiddenKeys.length} hidden donors, exceeding ${tie.slots} repeated slots.`,
          );
        }

        let nextPending: readonly PendingCardSearchStep[] = restSteps;

        if (allHiddenKeys.length === tie.slots) {
          nextPending = [];
        } else if (capped) {
          if (make !== "ANY") {
            throw new Error(
              `${label} returned ${config.pageSize} cards on narrowest make split; completeness unproven.`,
            );
          }

          if (id === "ANY") {
            nextPending = [...restSteps, ...yardCodes.map((yc) => ({ id: yc, make: "ANY" }))];
          } else {
            if (
              makes.length === 0 ||
              makes.length > URG_MAX_MAKES ||
              new Set(makes).size !== makes.length ||
              makes.some((mk) => !config.makePattern.test(mk))
            ) {
              throw new Error(`${label} invalid make selector for capped yard split.`);
            }

            const countsByMake = new Map<string, number>();

            for (const c of cards) {
              countsByMake.set(c.make, (countsByMake.get(c.make) ?? 0) + 1);
            }

            const orderedMakes = makes
              .map((mk, order) => ({ mk, order, count: countsByMake.get(mk) ?? 0 }))
              .sort((a, b) => b.count - a.count || a.order - b.order)
              .map((x) => x.mk);

            nextPending = [...restSteps, ...orderedMakes.map((mk) => ({ id, make: mk }))];
          }
        }

        if (nextPending.length === 0 && allHiddenKeys.length < tie.slots) {
          throw new Error(
            `${label} exhausted tie searches with ${allHiddenKeys.length}/${tie.slots} hidden donors.`,
          );
        }

        const nextTies =
          nextPending.length === 0
            ? state.pendingTies.filter((_, idx) => idx !== tieIndex)
            : state.pendingTies.map((t, idx) =>
                idx === tieIndex ? { ...t, hiddenKeys: allHiddenKeys, pending: nextPending } : t,
              );

        const baseDetailsUrl = config.searchUrl(date, id, make);

        const merged = mergeSamePageCardRows(
          newlyFoundCards.map((c) => toEmittedCard(c, baseDetailsUrl)),
          config.fallbackMergedDetailsUrl,
          label,
        );

        const cars: RawRowObservation<UrgEmittedCardRow>[] = merged.map((r, idx) => ({
          yardCode: r.yardCode,
          identityKey: inventoryVin(r.vin, r.year) ?? `${r.stock ?? "hidden"}-${idx}`,
          row: r,
        }));

        const next = nextPendingSearchReq(nextTies);

        return {
          cars,
          next: next.length > 0 ? next : undefined,
          state: { ...state, pendingTies: nextTies },
        };
      }

      const pageNum = Number(page.key.slice(`${config.source}:page:`.length));
      const label = `${config.source} page ${pageNum}`;

      if (!Number.isSafeInteger(pageNum) || pageNum < 1 || pageNum > config.maxPages) {
        throw new Error(`${label} invalid catalog page number.`);
      }

      config.verifyOwnerAndScope(clean, raw, "", "ANY", "ANY");

      const paging = parseCardPagination(
        clean,
        pageNum,
        config.maxPages,
        config.parseCatalogPageUrl,
        label,
      );

      if (state.lastPage !== null && state.lastPage !== paging.lastPage) {
        throw new Error(
          `${label} published terminal page drifted from ${state.lastPage} to ${paging.lastPage}.`,
        );
      }

      const makes = parseCardMakes(clean, label);
      const cards = parseCardDivs(clean, makes, config, label);

      if (
        cards.length < 1 ||
        cards.length > config.pageSize ||
        (pageNum < paging.lastPage && cards.length !== config.pageSize)
      ) {
        throw new Error(
          `${label} returned ${cards.length} cards (expected ${pageNum < paging.lastPage ? config.pageSize : `1..${config.pageSize}`}).`,
        );
      }

      const pageFp = urgFingerprint(JSON.stringify(cards.map(cardIdentityKey)));

      if (state.pageFingerprints.includes(pageFp)) {
        throw new Error(`${label} repeated an earlier page.`);
      }

      const isTerminal = paging.nextUrl === null;

      const tailStart = isTerminal
        ? terminalUnsetProcessingStart(cards, state.lastDate)
        : cards.length;

      const onPage = new Set<string>();
      let lastDate = state.lastDate;
      let ordered = state.ordered;
      let curDate = state.currentDate;
      let curKeys = [...state.currentDateKeys];
      let curKeySet = new Set(curKeys);
      let curRepeats = state.currentDateRepeats;
      const ties = [...state.pendingTies];
      const baseDetailsUrl = config.catalogPageUrl(pageNum);
      const pageRows: UrgEmittedCardRow[] = [];

      const flushTieIfRepeated = () => {
        if (curDate !== null && curRepeats > 0) {
          const totalExpected = curKeys.length + curRepeats;

          const initialSteps: readonly PendingCardSearchStep[] =
            totalExpected < config.pageSize
              ? [{ id: "ANY", make: "ANY" }]
              : yardCodes.map((yc) => ({ id: yc, make: "ANY" }));

          ties.push({
            date: curDate,
            slots: curRepeats,
            shownKeys: curKeys,
            hiddenKeys: [],
            pending: initialSteps,
          });
        }
      };

      for (let i = 0; i < cards.length; i += 1) {
        const rawCard = cards[i];

        if (rawCard === undefined) continue;
        const isUnsetTail = isTerminal && i >= tailStart;
        const key = cardIdentityKey(rawCard);

        if (onPage.has(key)) {
          throw new Error(`${label} lists duplicate card "${rawCard.stock}" (${rawCard.setDate}).`);
        }

        onPage.add(key);

        if (!isUnsetTail) {
          if (lastDate !== null && rawCard.setDate > lastDate) {
            ordered = false;
          }

          lastDate = rawCard.setDate;

          if (curDate !== rawCard.setDate) {
            flushTieIfRepeated();
            curDate = rawCard.setDate;
            curKeys = [];
            curKeySet = new Set();
            curRepeats = 0;
          }

          if (curKeySet.has(key)) {
            curRepeats += 1;
            continue;
          }

          curKeySet.add(key);
          curKeys.push(key);
        }

        const effectiveCard = isUnsetTail ? { ...rawCard, setDate: "" } : rawCard;
        pageRows.push(toEmittedCard(effectiveCard, baseDetailsUrl));
      }

      if (isTerminal) {
        flushTieIfRepeated();

        if (ties.length > 0 && !ordered) {
          throw new Error(
            `${label} repeats donors across pages but is no longer ordered by Set Date.`,
          );
        }

        if (ties.length > MAX_URG_TIE_SEARCHES) {
          throw new Error(`${label} exceeded max Set Date ties (${ties.length}).`);
        }
      }

      const merged = mergeSamePageCardRows(pageRows, config.fallbackMergedDetailsUrl, label);

      const cars: RawRowObservation<UrgEmittedCardRow>[] = merged.map((r, idx) => ({
        yardCode: r.yardCode,
        identityKey: inventoryVin(r.vin, r.year) ?? `${r.stock ?? "card"}-${pageNum}-${idx}`,
        row: r,
      }));

      const nextState: UrgPaginatedCardsState = {
        lastPage: paging.lastPage,
        pageFingerprints: [...state.pageFingerprints, pageFp],
        lastDate: isTerminal ? null : lastDate,
        ordered,
        currentDate: isTerminal ? null : curDate,
        currentDateKeys: isTerminal ? [] : curKeys,
        currentDateRepeats: isTerminal ? 0 : curRepeats,
        pendingTies: ties,
      };

      const next: readonly PageRequest[] =
        paging.nextUrl !== null
          ? [
              buildUrgPageRequest({
                key: `${config.source}:page:${pageNum + 1}`,
                kind: "listing",
                url: paging.nextUrl,
              }),
            ]
          : nextPendingSearchReq(ties);

      return {
        cars,
        next: next.length > 0 ? next : undefined,
        state: nextState,
      };
    },
    toVehicle(r, yardDef) {
      const vin = inventoryVin(r.vin, r.year);
      const yearNum = /^\d{4}$/u.test(r.year) ? Number(r.year) : null;
      const make = normalizeCanonicalMake(r.make);
      const model = r.model.trim();

      if (
        vin === null ||
        yearNum === null ||
        yearNum < 1886 ||
        yearNum > 2100 ||
        !config.isUsableText(make) ||
        !config.isUsableText(model)
      ) {
        return VehicleResult.rejected("Incomplete required card donor fields.", vin ?? undefined, {
          stockNumber: r.stock,
          partialVin: r.vin || null,
          year: yearNum,
          make: make || null,
          model: model || null,
        });
      }

      const fallbackYard = specByCode.get(yardDef.code);

      return VehicleResult.accepted({
        source: config.source,
        vin,
        year: yearNum,
        make,
        model,
        color: null,
        stockNumber: r.stock,
        imageUrl: r.imageUrl,
        availableDate: parseUrgDate(r.setDate, "iso"),
        locationCode: yardDef.code,
        locationName: yardDef.name,
        locationCity: yardDef.city,
        state: yardDef.stateName,
        stateAbbr: yardDef.state,
        lat: yardDef.lat ?? fallbackYard?.lat ?? 0,
        lng: yardDef.lng ?? fallbackYard?.lng ?? 0,
        section: null,
        row: r.row,
        space: null,
        detailsUrl: r.detailsUrl,
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      });
    },
  };
}
