import {
  Region,
  YardService,
  documentedOverride,
  inventoryVin,
  inventoryVinWithCheckDigit,
  type IngestionSource,
  type PageKind,
  type PageRequest,
  type SiteConfig,
  type UserAgentProfile,
  type YardDefinition,
} from "../engine/public.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "./transient-statuses.ts";

export type UrgLimitsPreset = "default" | "urg-3500ms" | "urg-uncached-60s";

export type UrgVinValidation = "syntax" | "check-digit";

export type UrgDateFormat = "ymd" | "iso";

export type UrgFacilityScopeMode = "strict-var-block" | "all-vars" | "all-vars-ci";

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

export interface UrgSelectOption {
  readonly value: string | null;
  readonly label: string;
  readonly selected: boolean;
}

interface UrgTableSections {
  readonly head: string;
  readonly body: string;
}

export interface UrgPaginationResult {
  readonly lastPage: number;
  readonly nextUrl: string | null;
}

const URG_TABLE_HEADERS = [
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

const DEFERRABLE_HTTP_STATUSES = [...TRANSIENT_ORIGIN_STATUSES] as const;
const EWEPULLET_DEFERRABLE_STATUSES = [403, ...TRANSIENT_ORIGIN_STATUSES] as const;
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

export function buildUrgSiteConfig(
  baseUrl: string,
  limitsPreset: UrgLimitsPreset,
  options?: {
    readonly userAgentProfile?: UserAgentProfile | undefined;
    readonly enforceTenPercentNotReadCap?: boolean | undefined;
  },
): SiteConfig {
  const cap = options?.enforceTenPercentNotReadCap === true;

  if (limitsPreset === "urg-uncached-60s") {
    return cap
      ? {
          baseUrl,
          platform: "urg-self-service",
          transport: "http",
          userAgentProfile: options?.userAgentProfile,
          limits: {
            requestTimeoutMs: documentedOverride(
              60_000,
              "Uncached Cloudways URG self-service pages take 18-26s and can reach 60s.",
            ),
            spacingMs: documentedOverride(3_500, "URG self-service WordPress origin pacing gap."),
            notReadMaxRatio: documentedOverride(
              0.1,
              "Legacy URG self-service connector enforces a 10% maximum rejection ratio.",
            ),
          },
        }
      : {
          baseUrl,
          platform: "urg-self-service",
          transport: "http",
          userAgentProfile: options?.userAgentProfile,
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
    return cap
      ? {
          baseUrl,
          platform: "urg-self-service",
          transport: "http",
          userAgentProfile: options?.userAgentProfile,
          limits: {
            spacingMs: documentedOverride(3_500, "URG self-service WordPress origin pacing gap."),
            notReadMaxRatio: documentedOverride(
              0.1,
              "Legacy URG self-service connector enforces a 10% maximum rejection ratio.",
            ),
          },
        }
      : {
          baseUrl,
          platform: "urg-self-service",
          transport: "http",
          userAgentProfile: options?.userAgentProfile,
          limits: {
            spacingMs: documentedOverride(3_500, "URG self-service WordPress origin pacing gap."),
          },
        };
  }

  return cap
    ? {
        baseUrl,
        platform: "urg-self-service",
        transport: "http",
        userAgentProfile: options?.userAgentProfile,
        limits: {
          notReadMaxRatio: documentedOverride(
            0.1,
            "Legacy URG self-service connector enforces a 10% maximum rejection ratio.",
          ),
        },
      }
    : {
        baseUrl,
        platform: "urg-self-service",
        transport: "http",
        userAgentProfile: options?.userAgentProfile,
      };
}

export function buildUrgPageRequest(input: {
  readonly key: string;
  readonly kind: PageKind;
  readonly url: string;
  readonly yardCode?: string | undefined;
  readonly slice?: PageRequest["slice"];
  readonly deferOn403?: boolean | undefined;
  readonly cacheBustParam?: string | undefined;
  readonly noCacheHeader?: boolean | undefined;
}): PageRequest {
  const deferrableStatuses =
    input.deferOn403 === true ? [...EWEPULLET_DEFERRABLE_STATUSES] : [...DEFERRABLE_HTTP_STATUSES];

  return {
    key: input.key,
    kind: input.kind,
    url: input.url,
    expectedMime: "text/html",
    followRedirects: false,
    deferrableStatuses,
    extraHeaders: input.noCacheHeader === true ? { "cache-control": "no-cache" } : undefined,
    cacheBustParam: input.cacheBustParam,
    yardCode: input.yardCode,
    slice: input.slice,
  };
}

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Deterministic 11-char base64url 64-bit fingerprint for compact crawl-wide sets and maps. */
export function urgCompactHash64(value: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;

  for (let i = 0; i < value.length; i += 1) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((ch + i) & 0xffff), 0x85ebca6b) >>> 0;
  }

  let bits = (BigInt(h1) << 32n) | BigInt(h2);
  let out = "";

  for (let i = 0; i < 11; i += 1) {
    out += BASE64URL_ALPHABET[Number(bits & 63n)] ?? "A";
    bits >>= 6n;
  }

  return out;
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

function stripUrgRawText(html: string): string {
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

export function verifyUrgFacilityScopeRequiredIds(
  rawHtml: string,
  requiredIds: readonly string[],
  yardIdPattern: RegExp,
  label: string,
): readonly string[] {
  const owners = [...rawHtml.matchAll(/\bvar\s+iisupullurgid\s*=\s*['"]([^'"]*)['"]/giu)];

  if (owners.length === 0) {
    throw new Error(`${label} iisupullurgid scope is missing.`);
  }

  const requiredSet = new Set(requiredIds);
  const extras = new Set<string>();
  let firstSortedSig: string | null = null;

  for (const match of owners) {
    const rawValue = match[1] ?? "";
    const tokens = rawValue.split(",").map((part) => part.trim());

    if (
      tokens.length === 0 ||
      tokens.length > 32 ||
      tokens.some((id) => !yardIdPattern.test(id)) ||
      new Set(tokens).size !== tokens.length
    ) {
      throw new Error(`${label} iisupullurgid scope contains invalid or duplicate yard IDs.`);
    }

    for (const reqId of requiredSet) {
      if (!tokens.includes(reqId)) {
        throw new Error(
          `${label} iisupullurgid scope lost required yard "${reqId}" (got "${rawValue}").`,
        );
      }
    }

    const sortedSig = [...tokens].sort().join(",");

    if (firstSortedSig !== null && firstSortedSig !== sortedSig) {
      throw new Error(`${label} iisupullurgid declarations disagree across page.`);
    }

    firstSortedSig = sortedSig;

    for (const id of tokens) {
      if (!requiredSet.has(id)) extras.add(id);
    }
  }

  return [...extras].sort();
}

export function verifyUrgFacilityScope(
  rawHtml: string,
  expectedUrgId: string,
  mode: UrgFacilityScopeMode,
  label: string,
): void {
  if (mode === "all-vars" || mode === "all-vars-ci") {
    const owners = [...rawHtml.matchAll(/\bvar\s+iisupullurgid\s*=\s*['"]([^'"]*)['"]/giu)];
    const expected = mode === "all-vars-ci" ? expectedUrgId.toUpperCase() : expectedUrgId;

    if (
      owners.length === 0 ||
      owners.some((m) => (mode === "all-vars-ci" ? (m[1] ?? "").toUpperCase() : m[1]) !== expected)
    ) {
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

function extractUrgTableSections(tableHtml: string): UrgTableSections {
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
  const leftoverBody = body.replace(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/giu, "").trim();

  if (
    rowMatches.length < options.minRows ||
    rowMatches.length > options.maxRows ||
    rowMatches.length * 2 !== trTagCount ||
    leftoverBody.length > 0
  ) {
    throw new Error(
      `${options.label} table row count (${rowMatches.length}) outside [${options.minRows}, ${options.maxRows}], truncated, or contains stray tbody content.`,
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

export function parseUrgPaginationNavs(
  cleanHtml: string,
  options: {
    readonly label: string;
    readonly origin: string;
    readonly expectedPage: number;
    readonly maxPages: number;
    readonly requireTwoNavs?: boolean | undefined;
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

function urgStripCacheBust(rawUrl: string): string {
  const url = new URL(rawUrl);
  url.searchParams.delete("cb");

  return url.href;
}

export function parseAlln1StyleStock(raw: string): string | null {
  const value = urgOptionalText(raw);

  return value !== null && /^[A-Z0-9][A-Z0-9-]{1,39}$/iu.test(value) ? value : null;
}

export function createAlln1StylePageUrlParser(origin: string, maxPages: number) {
  return (rawUrl: string, nonce: string | null) => {
    const url = URL.parse(rawUrl);

    if (
      url === null ||
      url.origin !== origin ||
      url.pathname !== "/inventory/ANY/ANY/" ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.hash.length > 0
    ) {
      return null;
    }

    const keys = nonce === null ? ["k", "view", "pagenum"] : ["k", "view", "cb", "pagenum"];
    const entries = [...url.searchParams.entries()];

    if (
      entries.some(([k]) => !keys.includes(k)) ||
      keys.some(
        (k) =>
          url.searchParams.getAll(k).length !==
          (k === "pagenum" && !url.searchParams.has(k) ? 0 : 1),
      ) ||
      url.searchParams.get("k") !== "1" ||
      url.searchParams.get("view") !== "table" ||
      (nonce !== null && url.searchParams.get("cb") !== nonce)
    ) {
      return null;
    }

    const rawPage = url.searchParams.get("pagenum") ?? "1";

    if (!/^[1-9]\d*$/u.test(rawPage)) return null;
    const page = Number(rawPage);

    return page <= maxPages
      ? { page, canonicalUrl: nonce === null ? url.href : urgStripCacheBust(url.href) }
      : null;
  };
}

export function createAlln1StylePhotoParser(yardCode: string, pathRe: RegExp) {
  const lowerCode = yardCode.toLowerCase();

  return (cellHtml: string, stock: string): string | null => {
    try {
      const images = [...cellHtml.matchAll(/<img\b[^>]*>/giu)].filter(([tag]) =>
        hasUrgClass(tag, "main-vehicle-img"),
      );

      const links = [...cellHtml.matchAll(/<a\b[^>]*>/giu)];

      if (images.length !== 1 || links.length !== 1) return null;
      const src = readUrgDecodedAttr(images[0]?.[0] ?? "", "src");
      const href = readUrgDecodedAttr(links[0]?.[0] ?? "", "href");
      const url = src !== null ? URL.parse(src) : null;

      if (
        url === null ||
        src !== href ||
        url.protocol !== "https:" ||
        url.hostname !== "da8h1v3w8q6n5.cloudfront.net" ||
        url.username.length > 0 ||
        url.password.length > 0 ||
        url.port.length > 0 ||
        url.search.length > 0 ||
        url.hash.length > 0 ||
        parseAlln1StyleStock(stock) === null
      ) {
        return null;
      }

      const match = pathRe.exec(url.pathname);

      return match !== null &&
        match[1]?.toLowerCase() === lowerCode &&
        match[2] === stock &&
        match[3] === stock
        ? url.href
        : null;
    } catch {
      return null;
    }
  };
}
