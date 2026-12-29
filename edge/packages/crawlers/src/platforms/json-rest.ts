import { readHtmlText, Schema, type PageBody, type YardGuardFailure } from "../engine/public.ts";

const UNKNOWN_TEXT_RE = /^(?:unknown|other|n\/?a|null|none|undefined|not\s+available|[-?]+)$/iu;

const HTML_ENTITY_MAP = new Map(
  Object.entries({
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  }),
);

const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json);

export interface OffsetPageValidation {
  readonly totalPages: number;
}

export interface OwnerGuardOutcome {
  readonly yardGuardFailure: YardGuardFailure;
}

/** Rejects partial HTTP 206 bodies and decodes a JSON payload against an Effect Schema. */
export function decodeJsonBody<S extends Schema.Top & { readonly DecodingServices: never }>(
  body: Pick<PageBody, "status" | "body">,
  schema: S,
  context: string,
): S["Type"] {
  if (body.status === 206) {
    throw new Error(`${context}: HTTP 206 partial response cannot prove completeness.`);
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(body.body);
  } catch (cause) {
    throw new Error(
      `${context}: invalid JSON (${cause instanceof Error ? cause.message : String(cause)}).`,
    );
  }

  try {
    return Schema.decodeUnknownSync(schema)(parsed);
  } catch (cause) {
    throw new Error(
      `${context}: unexpected JSON shape (${cause instanceof Error ? cause.message : String(cause)}).`,
    );
  }
}

/** Decodes a JSON value against a schema, returning null instead of throwing on mismatch. */
export function decodeJsonOrNull<S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  value: Schema.Json | undefined,
): S["Type"] | null {
  try {
    return Schema.decodeUnknownSync(schema)(value);
  } catch {
    return null;
  }
}

/** Rejects objects carrying unexpected top-level or record keys (fail closed on new pagination/filter controls). */
export function assertAllowedKeys(
  value: Schema.Json,
  allowed: ReadonlySet<string>,
  context: string,
): Readonly<Record<string, Schema.Json>> {
  if (!Schema.is(JsonRecordSchema)(value)) {
    throw new Error(`${context}: expected JSON object.`);
  }

  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new Error(`${context}: unexpected JSON property "${key}".`);
    }
  }

  return value;
}

/** Fail-closed offset/page-number pagination check (exact item count, bounds, and terminal flag). */
export function validateOffsetPage(input: {
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  readonly itemCount: number;
  readonly hasNext: boolean;
  readonly maxPages?: number | undefined;
  readonly context: string;
}): OffsetPageValidation {
  const { page, pageSize, total, itemCount, hasNext, maxPages, context } = input;

  if (!Number.isInteger(total) || total < 1 || !Number.isInteger(pageSize) || pageSize < 1) {
    throw new Error(`${context}: invalid total (${total}) or pageSize (${pageSize}).`);
  }

  const totalPages = Math.ceil(total / pageSize);

  if (maxPages !== undefined && totalPages > maxPages) {
    throw new Error(`${context}: totalPages ${totalPages} exceeds bound ${maxPages}.`);
  }

  if (!Number.isInteger(page) || page < 1 || page > totalPages) {
    throw new Error(`${context}: page ${page} outside 1..${totalPages}.`);
  }

  const expectedCount = page < totalPages ? pageSize : total - (totalPages - 1) * pageSize;

  if (itemCount !== expectedCount) {
    throw new Error(
      `${context}: page ${page}/${totalPages} returned ${itemCount} items, expected ${expectedCount} (total=${total}).`,
    );
  }

  const expectedHasNext = page < totalPages;

  if (hasNext !== expectedHasNext) {
    throw new Error(
      `${context}: page ${page}/${totalPages} hasNext=${String(hasNext)}, expected ${String(expectedHasNext)}.`,
    );
  }

  return { totalPages };
}

/** Ensures a total count reported by an API does not drift across pages of a single census. */
export function assertStableTotal(
  expectedTotal: number | null,
  observedTotal: number,
  context: string,
): number {
  if (expectedTotal !== null && expectedTotal !== observedTotal) {
    throw new Error(
      `${context}: advertised total drifted mid-census from ${expectedTotal} to ${observedTotal}.`,
    );
  }

  return observedTotal;
}

export function ownerGuardFailure(yardCode: string, detail: string): OwnerGuardOutcome {
  return {
    yardGuardFailure: {
      yardCode,
      reason: "owner-or-config-changed",
      detail,
    },
  };
}

export function stripHtmlCommentsAndRawBlocks(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, " ");
}

export function assertCompleteHtmlDocument(html: string, context: string): string {
  const cleaned = stripHtmlCommentsAndRawBlocks(html);

  if (!/<\/body\s*>\s*<\/html\s*>\s*$/iu.test(cleaned)) {
    throw new Error(`${context}: HTML document is truncated.`);
  }

  return cleaned;
}

export function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/giu,
    (match, dec?: string, hex?: string, named?: string) => {
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);

        return Number.isSafeInteger(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }

      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);

        return Number.isSafeInteger(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }

      if (named !== undefined) {
        return HTML_ENTITY_MAP.get(named.toLowerCase()) ?? match;
      }

      return match;
    },
  );
}

export function htmlAttribute(tag: string, name: string): string | null {
  const target = name.toLowerCase();
  const body = tag.replace(/^<[a-z0-9:-]+/iu, "").replace(/\/?>$/u, "");

  for (const match of body.matchAll(
    /([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu,
  )) {
    const attrName = match[1]?.toLowerCase();

    if (attrName !== target) continue;

    return decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? "");
  }

  return null;
}

export function extractHtmlElements(
  html: string,
  tagName: string,
  predicate?: (openTag: string) => boolean,
): readonly { readonly openTag: string; readonly innerHtml: string }[] {
  const re = new RegExp(`<${tagName}\\b([^>]*)>([\\s\\S]*?)<\\/${tagName}\\s*>`, "giu");
  const out: { readonly openTag: string; readonly innerHtml: string }[] = [];

  for (const match of html.matchAll(re)) {
    const openTag = `<${tagName}${match[1] ?? ""}>`;

    if (predicate === undefined || predicate(openTag)) {
      out.push({ openTag, innerHtml: match[2] ?? "" });
    }
  }

  return out;
}

export function extractCanonicalHrefs(html: string): readonly string[] {
  const hrefs: string[] = [];

  for (const [tag] of html.matchAll(/<link\b[^>]*>/giu)) {
    if (htmlAttribute(tag, "rel")?.trim().toLowerCase() !== "canonical") continue;
    const href = htmlAttribute(tag, "href");

    if (href !== null) hrefs.push(href);
  }

  return hrefs;
}

export function extractAnchorHrefs(html: string): readonly string[] {
  const hrefs: string[] = [];

  for (const [tag] of html.matchAll(/<a\b[^>]*>/giu)) {
    const href = htmlAttribute(tag, "href");

    if (href !== null) hrefs.push(href);
  }

  return hrefs;
}

export function htmlVisibleText(html: string): string {
  return readHtmlText(html);
}

export function cleanOptionalText(raw: string | null | undefined, maxLen = 200): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();

  if (trimmed.length === 0 || trimmed.length > maxLen) return null;

  for (const ch of trimmed) {
    const code = ch.charCodeAt(0);

    if (code < 32 || code === 127) return null;
  }

  return UNKNOWN_TEXT_RE.test(trimmed) ? null : trimmed;
}

export function formatCalendarDate(year: number, month: number, day: number): string | null {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < 1886 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return null;
  }

  const dt = new Date(Date.UTC(year, month - 1, day));

  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }

  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function normalizePublicHttpUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();

  if (trimmed.length === 0) return null;
  const url = URL.parse(trimmed);

  if (
    url === null ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    return null;
  }

  return url.href;
}

export function hasValidCoordinates(
  lat: number | null | undefined,
  lng: number | null | undefined,
): boolean {
  return (
    lat !== null &&
    lat !== undefined &&
    lng !== null &&
    lng !== undefined &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180 &&
    !(lat === 0 && lng === 0)
  );
}
