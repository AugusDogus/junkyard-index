import * as Engine from "../engine/public.ts";

export interface CarriedDonorRow {
  readonly kind: "carried";
  readonly vehicle: Engine.CensusVehicle;
}

export interface HtmlElementBlock {
  readonly tag: string;
  readonly body: string;
  readonly full: string;
}

const DEFAULT_HTML_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["nbsp", " "],
  ["quot", '"'],
  ["apos", "'"],
  ["lt", "<"],
  ["gt", ">"],
  ["middot", "\u00b7"],
  ["hellip", "\u2026"],
  ["times", "\u00d7"],
  ["ndash", "\u2013"],
  ["mdash", "\u2014"],
  ["rarr", "\u2192"],
  ["rsquo", "'"],
  ["lsquo", "'"],
  ["rdquo", '"'],
  ["ldquo", '"'],
]);

export type PendingDonorMap<T> = Readonly<Record<string, T>>;

/**
 * Indexes prior live vehicles for a single yard by exact `detailsUrl`.
 * Any duplicate URL in `priorRun` is marked `null` (ambiguous) so the caller
 * re-fetches that donor detail page instead of guessing.
 */
export function indexPriorDonorsByUrl(
  priorRun: Engine.PriorRunSnapshot | undefined,
  yardCode: string,
): ReadonlyMap<string, Engine.CensusVehicle | null> {
  const index = new Map<string, Engine.CensusVehicle | null>();

  for (const vehicle of priorRun?.priorVehiclesByYard?.get(yardCode) ?? []) {
    const url = vehicle.detailsUrl?.trim() ?? "";

    if (url.length === 0) continue;

    if (Engine.inventoryVin(vehicle.vin, String(vehicle.year)) === null) continue;

    if (index.has(url)) index.set(url, null);
    else index.set(url, vehicle);
  }

  return index;
}

const UTC_DAY_MS = 86_400_000;

/**
 * Deterministic 32-bit FNV-1a hash used to partition donor detail URLs across
 * UTC-day refresh cohorts with zero stored cursor state.
 */
export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;

  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }

  return hash >>> 0;
}

/**
 * Returns true on the single UTC day out of every `refreshCycleDays` when a
 * carried donor's detail page must be re-fetched so sold or unavailable units
 * cannot stay live indefinitely.
 */
export function isCohortRefreshDue(input: {
  readonly detailsUrl: string;
  readonly fetchedAtMs: number;
  readonly refreshCycleDays: number;
}): boolean {
  if (input.refreshCycleDays <= 1) return true;
  const utcDay = Math.floor(input.fetchedAtMs / UTC_DAY_MS);

  return (fnv1a32(input.detailsUrl) + utcDay) % input.refreshCycleDays === 0;
}

const normAlnum = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]/gu, "");

const alnumTokens = (value: string): readonly string[] =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter((token) => token.length >= 2);

/**
 * Checks whether a live catalog card's model text still agrees with a carried
 * prior vehicle's model. Allows suffix expansion (for example `F550` vs
 * `F550 Super Duty` or `GLC 300` vs `GLC-Class`), while rejecting retitled
 * listings (for example `CASCADIA` -> `ZZ999` or `Civic` -> `Accord`).
 */
export function catalogModelMatches(cardModelText: string, priorModel: string): boolean {
  const cardNorm = normAlnum(cardModelText);
  const priorNorm = normAlnum(priorModel);

  if (cardNorm.length === 0 || priorNorm.length === 0) return false;

  if (cardNorm === priorNorm || cardNorm.includes(priorNorm) || priorNorm.includes(cardNorm)) {
    return true;
  }

  const cardTokens = alnumTokens(cardModelText);
  const priorTokens = alnumTokens(priorModel);

  return priorTokens.some((pt) =>
    cardTokens.some(
      (ct) =>
        ct === pt || (pt.length >= 3 && ct.startsWith(pt)) || (ct.length >= 3 && pt.startsWith(ct)),
    ),
  );
}

/**
 * Resolves an unchanged donor from `priorRun` when its live catalog card still
 * matches the carried vehicle's identity and it is not due for its periodic
 * UTC-day cohort refresh. Returns `null` whenever the donor is new, ambiguous,
 * scheduled for refresh, or its catalog-visible fields changed.
 */
export function matchCarriedDonor(input: {
  readonly priorByUrl: ReadonlyMap<string, Engine.CensusVehicle | null>;
  readonly detailsUrl: string;
  readonly fetchedAtMs: number;
  readonly refreshCycleDays: number;
  readonly matchesCatalog: (prior: Engine.CensusVehicle) => boolean;
  readonly withCatalogFields?: ((prior: Engine.CensusVehicle) => Engine.CensusVehicle) | undefined;
}): Engine.CensusVehicle | null {
  if (
    isCohortRefreshDue({
      detailsUrl: input.detailsUrl,
      fetchedAtMs: input.fetchedAtMs,
      refreshCycleDays: input.refreshCycleDays,
    })
  ) {
    return null;
  }

  const prior = input.priorByUrl.get(input.detailsUrl);

  if (prior === undefined || prior === null) return null;

  if (!input.matchesCatalog(prior)) return null;

  return input.withCatalogFields !== undefined ? input.withCatalogFields(prior) : prior;
}

export function carriedDonorObservation(
  yardCode: string,
  vehicle: Engine.CensusVehicle,
): Engine.RawRowObservation<CarriedDonorRow> {
  return {
    yardCode,
    identityKey: vehicle.detailsUrl ?? vehicle.vin,
    row: { kind: "carried", vehicle },
  };
}

/**
 * Strips comments and `<script>`/`<style>` raw-text elements, failing closed
 * if any unclosed comment or raw-text element remains.
 */
export function stripRawText(html: string): string {
  const clean = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");

  if (/<!--|<(?:script|style)\b/iu.test(clean)) {
    throw new Error("Unclosed HTML comment or raw-text element.");
  }

  return clean;
}

/**
 * Extracts a single HTML attribute value from an opening tag, failing closed
 * on duplicate attributes of the same name. Values remain raw (undecoded).
 */
export function htmlAttribute(tag: string, name: string): string | null {
  const target = name.toLowerCase();

  const matches = [
    ...tag.matchAll(/([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu),
  ].filter((match) => match[1]?.toLowerCase() === target);

  if (matches.length > 1) {
    throw new Error(`Duplicate HTML attribute "${name}".`);
  }

  const match = matches[0];

  return match !== undefined ? (match[2] ?? match[3] ?? match[4] ?? "") : null;
}

export function hasHtmlClass(tag: string, className: string): boolean {
  return (htmlAttribute(tag, "class") ?? "").split(/\s+/u).includes(className);
}

/**
 * Strips markup tags, decodes HTML character references, and collapses
 * whitespace. When `strictEntities` is true, throws on unknown named entities
 * or invalid numeric code points.
 */
export function decodeHtmlText(
  raw: string,
  options?: {
    readonly strictEntities?: boolean | undefined;
    readonly entityMap?: ReadonlyMap<string, string> | undefined;
  },
): string {
  const entities = options?.entityMap ?? DEFAULT_HTML_ENTITIES;
  const strict = options?.strictEntities === true;

  return raw
    .replace(/<[^>]*>/gu, " ")
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, (entity, key: string) => {
      if (!key.startsWith("#")) {
        const value = entities.get(key.toLowerCase());

        if (value !== undefined) return value;

        if (strict) throw new Error(`Unsupported HTML entity ${entity}.`);

        return entity;
      }

      const hex = /^#x/iu.test(key);
      const code = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);

      if (code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        if (strict) throw new Error(`Invalid HTML character reference ${entity}.`);

        return entity;
      }

      return String.fromCodePoint(code);
    })
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Extracts balanced element regions without browser HTML repair. Throws if an
 * opened matching region is never closed, or if `disallowNestedMatch` is true
 * and a matching nested opening tag appears inside an open region.
 */
export function balancedElements(
  html: string,
  tagName: string,
  predicate: (openTag: string) => boolean = () => true,
  options?: { readonly disallowNestedMatch?: boolean | undefined },
): readonly HtmlElementBlock[] {
  const blocks: HtmlElementBlock[] = [];
  const pattern = new RegExp(`<\\/?${tagName}\\b[^>]*>`, "giu");
  let opening: { readonly start: number; readonly end: number; readonly tag: string } | null = null;
  let depth = 0;

  for (const match of html.matchAll(pattern)) {
    const tag = match[0];
    const index = match.index ?? 0;

    if (opening === null) {
      if (!tag.startsWith("</") && predicate(tag)) {
        opening = { start: index, end: index + tag.length, tag };
        depth = 1;
      }
    } else if (tag.startsWith("</")) {
      depth -= 1;

      if (depth === 0) {
        blocks.push({
          tag: opening.tag,
          body: html.slice(opening.end, index),
          full: html.slice(opening.start, index + tag.length),
        });
        opening = null;
      }
    } else {
      if (options?.disallowNestedMatch === true && predicate(tag)) {
        throw new Error(`Nested <${tagName}> region encountered.`);
      }

      depth += 1;
    }
  }

  if (opening !== null) {
    throw new Error(`Unclosed <${tagName}> region encountered.`);
  }

  return blocks;
}

export function requireCompleteHtml(html: string, label: string, allowBodyClose = false): void {
  const closing = allowBodyClose ? /<\/(?:html|body)\s*>\s*$/iu : /<\/html\s*>\s*$/iu;

  if (!closing.test(html)) {
    throw new Error(`${label} HTML document is truncated.`);
  }
}

export function omitPendingEntry<T>(pending: PendingDonorMap<T>, key: string): PendingDonorMap<T> {
  const entries = Object.entries(pending).filter(([k]) => k !== key);

  return Object.fromEntries(entries);
}
