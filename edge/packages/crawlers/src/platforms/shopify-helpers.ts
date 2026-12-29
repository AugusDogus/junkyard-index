import {
  VehicleResult,
  inventoryVin,
  inventoryVinWithCheckDigit,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  type CensusVehicle,
  type IngestionSource,
  type RawRowObservation,
  type RejectedRowObservation,
  type YardDefinition,
} from "../engine/public.ts";

export interface ShopifyValidationPolicy {
  readonly requireVinCheckDigit: boolean;
  readonly minYear?: number | undefined;
  readonly useFetchedMaxYear?: boolean | undefined;
  readonly strictAlphaMakeModel?: boolean | undefined;
  readonly includeSourceMake?: boolean | undefined;
}

export type ShopifyDonorRow = {
  readonly id: string;
  readonly vin: string;
  readonly extraObservedVins?: readonly string[];
  readonly year: string;
  readonly make: string;
  readonly sourceMake?: string | null;
  readonly model: string;
  readonly status: "active" | "excluded";
  readonly reasons: readonly string[];
  readonly detailsUrl: string | null;
  readonly imageUrl: string | null;
  readonly color: string | null;
  readonly stockNumber: string | null;
  readonly availableDate?: string | null;
  readonly engine?: string | null;
  readonly transmission?: string | null;
  readonly trim?: string | null;
  readonly conflictSignature: string;
};

export interface ShopifyInventoryParseResult {
  readonly donors: readonly ShopifyDonorRow[];
  readonly claimedTotal?: number | undefined;
}

export interface ShopifyResolvedDonors {
  readonly cars: readonly RawRowObservation<ShopifyEmittedRow>[];
  readonly rejected: readonly RejectedRowObservation[];
}

export interface ShopifyEmittedRow {
  readonly donor: ShopifyDonorRow;
  readonly fetchedYear: number;
}

export type ShopifyOwnerCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly detail: string };

export interface ShopifyHtmlElement {
  readonly tag: string;
  readonly body: string;
}

const NAMED_HTML_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["nbsp", " "],
  ["quot", '"'],
  ["apos", "'"],
  ["lt", "<"],
  ["gt", ">"],
]);

const ACCESS_CONTROL_RE =
  /access denied|checking your browser|just a moment|request rejected|unusual traffic/iu;

const PLACEHOLDER_TEXT_RE = /^(?:unknown|n\/a)$/iu;

export function stripShopifyRawText(html: string): string {
  const clean = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");

  if (/<!--|<(?:script|style)\b/iu.test(clean)) {
    throw new Error("Unclosed Shopify HTML comment or raw-text element.");
  }

  return clean;
}

export function shopifyHtmlText(raw: string): string {
  return raw
    .replace(/<[^>]*>/gu, " ")
    .replace(/&(#x[\da-f]+|#\d+|amp|nbsp|quot|apos|lt|gt);/giu, (literal: string, key: string) => {
      if (!key.startsWith("#")) return NAMED_HTML_ENTITIES.get(key.toLowerCase()) ?? literal;
      const isHex = /^#x/iu.test(key);
      const point = Number.parseInt(key.slice(isHex ? 2 : 1), isHex ? 16 : 10);

      return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
        ? String.fromCodePoint(point)
        : literal;
    })
    .replace(/\s+/gu, " ")
    .trim();
}

export function shopifyHtmlAttribute(tag: string, name: string): string | null {
  const target = name.toLowerCase();

  const attributes = [
    ...tag.matchAll(/([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu),
  ].filter((match) => match[1]?.toLowerCase() === target);

  if (attributes.length > 1) {
    throw new Error(`Duplicate Shopify HTML attribute "${name}".`);
  }

  const match = attributes[0];

  if (match === undefined) return null;

  return shopifyHtmlText(match[2] ?? match[3] ?? match[4] ?? "");
}

export function shopifyHasClass(tag: string, className: string): boolean {
  return (shopifyHtmlAttribute(tag, "class") ?? "").split(/\s+/u).includes(className);
}

export function shopifyBalancedElements(
  raw: string,
  tagName: string,
  predicate: (tag: string) => boolean = () => true,
): readonly ShopifyHtmlElement[] {
  const blocks: ShopifyHtmlElement[] = [];
  let opening: { readonly tag: string; readonly end: number } | null = null;
  let depth = 0;

  for (const match of raw.matchAll(new RegExp(`<\\/?${tagName}\\b[^>]*>`, "giu"))) {
    const tag = match[0];

    if (opening === null) {
      if (!tag.startsWith("</") && predicate(tag)) {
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
    throw new Error(`Unclosed Shopify <${tagName}> element.`);
  }

  return blocks;
}

export function shopifyUniqueRegion(raw: string, predicate: (tag: string) => boolean): string {
  const blocks = shopifyBalancedElements(raw, "div", predicate);
  const region = blocks[0];

  if (region === undefined || blocks.length !== 1) {
    throw new Error("Expected exactly one complete Shopify inventory region.");
  }

  return region.body;
}

export function validateShopifyDocument(
  raw: string,
  options?: {
    readonly strictSingleTags?: boolean | undefined;
    readonly rejectAccessControl?: boolean | undefined;
  },
): string {
  const html = stripShopifyRawText(raw);

  if (options?.strictSingleTags === true) {
    const tagCountsBad = [/<html\b/giu, /<body\b/giu, /<\/body\s*>/giu, /<\/html\s*>/giu].some(
      (pattern) => [...html.matchAll(pattern)].length !== 1,
    );

    if (tagCountsBad || !/<\/body\s*>\s*<\/html\s*>\s*$/iu.test(html)) {
      throw new Error("Shopify HTML document is incomplete or malformed.");
    }
  } else if (
    !/<html\b/iu.test(html) ||
    !/<body\b/iu.test(html) ||
    !/<\/body\s*>\s*<\/html\s*>\s*$/iu.test(html)
  ) {
    throw new Error("Shopify HTML document is incomplete.");
  }

  if (options?.rejectAccessControl === true && ACCESS_CONTROL_RE.test(shopifyHtmlText(html))) {
    throw new Error("Shopify HTML response contains access-control interstitial content.");
  }

  return html;
}

export function shopifyCanonicalUrl(html: string): string | null {
  const links = [...html.matchAll(/<link\b[^>]*>/giu)].filter(
    ([tag]) => shopifyHtmlAttribute(tag, "rel") === "canonical",
  );

  return links.length === 1 ? shopifyHtmlAttribute(links[0]?.[0] ?? "", "href") : null;
}

export function shopifyOwnedUrl(raw: string, origin: string): URL | null {
  const parsed = URL.parse(raw, origin);

  return parsed !== null &&
    parsed.origin === origin &&
    parsed.username.length === 0 &&
    parsed.password.length === 0 &&
    parsed.hash.length === 0
    ? parsed
    : null;
}

export function shopifyImageUrl(
  raw: string | null | undefined,
  allowedHosts: readonly string[],
): string | null {
  if (raw === null || raw === undefined || raw.trim().length === 0) return null;
  const parsed = URL.parse(raw.startsWith("//") ? `https:${raw}` : raw);

  return parsed !== null &&
    parsed.protocol === "https:" &&
    parsed.username.length === 0 &&
    parsed.password.length === 0 &&
    allowedHosts.includes(parsed.hostname)
    ? parsed.href
    : null;
}

export function shopifyContinuationControls(raw: string): readonly string[] {
  const controls: string[] = [];

  for (const match of raw.matchAll(/<(a|button)\b([^>]*)>([\s\S]*?)<\/\1\s*>/giu)) {
    const attrs = match[2] ?? "";

    if (
      /paginat|page-link|page-numbers|load.?more/iu.test(
        shopifyHtmlAttribute(attrs, "class") ?? "",
      ) ||
      /\b(?:next|prev|last)\b/iu.test(shopifyHtmlAttribute(attrs, "rel") ?? "") ||
      /[?&](?:page|paged|p|offset|start)=\d+|\/page\/\d+(?:[/?#]|$)/iu.test(
        shopifyHtmlAttribute(attrs, "href") ?? "",
      ) ||
      /^(?:next(?: page)?|previous(?: page)?|load more|show more)$/iu.test(
        shopifyHtmlText(match[3] ?? ""),
      )
    ) {
      controls.push(match[0]);
    }
  }

  for (const [tag] of raw.matchAll(/<(?:div|nav|ul|li|button|input)\b[^>]*>/giu)) {
    if (
      /paginat|page-numbers|load.?more/iu.test(shopifyHtmlAttribute(tag, "class") ?? "") ||
      ["data-next-page", "data-next-url", "data-next-cursor"].some(
        (key) => shopifyHtmlAttribute(tag, key) !== null,
      )
    ) {
      controls.push(tag);
    }
  }

  for (const match of shopifyHtmlText(raw).matchAll(
    /\b(?:displaying|showing)\s+(\d+)(?:\s*-\s*(\d+))?\s+of\s+(\d+)/giu,
  )) {
    if (Number(match[2] ?? match[1]) < Number(match[3])) {
      controls.push(match[0]);
    }
  }

  return controls;
}

export function shopifyOptionalText(
  raw: string | null | undefined,
  options: {
    readonly placeholders: RegExp;
    readonly requireAlnum?: boolean | undefined;
    readonly maxLength?: number | undefined;
  },
): string | null {
  const trimmed = raw?.trim() ?? "";

  if (trimmed.length === 0) return null;

  if (options.maxLength !== undefined && trimmed.length > options.maxLength) return null;

  if (options.requireAlnum === true && !/[a-z0-9]/iu.test(trimmed)) return null;

  if (options.placeholders.test(trimmed)) return null;

  return trimmed;
}

export function shopifyDonorConflictSignature(row: {
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly status: "active" | "excluded";
  readonly stockNumber: string | null;
  readonly detailsUrl: string | null;
}): string {
  return JSON.stringify([
    row.year,
    row.make.toLowerCase(),
    row.model.toLowerCase(),
    row.status,
    row.stockNumber,
    row.detailsUrl,
  ]);
}

function collectObservedVins(donor: ShopifyDonorRow): readonly string[] {
  const candidates =
    donor.extraObservedVins !== undefined ? [donor.vin, ...donor.extraObservedVins] : [donor.vin];

  const seen = new Set<string>();

  for (const candidate of candidates) {
    const parsed = inventoryVin(candidate, donor.year);

    if (parsed !== null) seen.add(parsed);
  }

  return [...seen];
}

export function resolveShopifyDonors(
  yardCode: string,
  donors: readonly ShopifyDonorRow[],
  fetchedYear: number,
): ShopifyResolvedDonors {
  const signaturesByVin = new Map<string, Set<string>>();
  const observedByIndex: (readonly string[])[] = [];

  for (const donor of donors) {
    const observed = collectObservedVins(donor);
    observedByIndex.push(observed);

    for (const vin of observed) {
      let set = signaturesByVin.get(vin);

      if (set === undefined) {
        set = new Set();
        signaturesByVin.set(vin, set);
      }

      set.add(donor.conflictSignature);
    }
  }

  const conflicts = new Set<string>();

  for (const [vin, set] of signaturesByVin) {
    if (set.size > 1) conflicts.add(vin);
  }

  const cars: RawRowObservation<ShopifyEmittedRow>[] = [];
  const rejected: RejectedRowObservation[] = [];

  for (let i = 0; i < donors.length; i += 1) {
    const donor = donors[i];

    if (donor === undefined) continue;
    const observed = observedByIndex[i] ?? [];
    const conflict = observed.some((vin) => conflicts.has(vin));

    if (donor.status === "excluded" && !conflict) {
      continue;
    }

    const parsedYear = /^\d{4}$/u.test(donor.year) ? Number(donor.year) : null;

    if (conflict) {
      rejected.push({
        yardCode,
        vin: observed[0] ?? null,
        reason: "conflicting-native-identity-claims",
        context: {
          stockNumber: donor.stockNumber,
          partialVin: donor.vin.trim().length > 0 ? donor.vin.trim() : null,
          year: parsedYear,
          make: donor.make.trim().length > 0 ? donor.make.trim() : null,
          model: donor.model.trim().length > 0 ? donor.model.trim() : null,
        },
      });
      continue;
    }

    cars.push({
      yardCode,
      identityKey: observed[0] ?? donor.id,
      row: { donor, fetchedYear },
    });
  }

  return { cars, rejected };
}

export function defaultShopifyToVehicle(
  source: IngestionSource,
  emitted: ShopifyEmittedRow,
  yard: YardDefinition,
  policy: ShopifyValidationPolicy,
): VehicleResult {
  const { donor, fetchedYear } = emitted;
  const minYear = policy.minYear ?? 1886;
  const maxYear = policy.useFetchedMaxYear === true ? fetchedYear + 1 : 2100;

  const primaryObservedVin = inventoryVin(donor.vin, donor.year);

  const fallbackObservedVin =
    primaryObservedVin ??
    donor.extraObservedVins
      ?.map((candidate) => inventoryVin(candidate, donor.year))
      .find((parsed): parsed is string => parsed !== null) ??
    null;

  const vin = policy.requireVinCheckDigit
    ? inventoryVinWithCheckDigit(donor.vin, donor.year)
    : primaryObservedVin;

  const validYearFormat = /^\d{4}$/u.test(donor.year);
  const year = validYearFormat ? Number(donor.year) : null;
  const yearOk = year !== null && year >= minYear && year <= maxYear;

  const makeTrimmed = donor.make.trim();
  const modelTrimmed = donor.model.trim();

  const makeOk =
    policy.strictAlphaMakeModel !== false
      ? /[a-z]/iu.test(makeTrimmed) && !PLACEHOLDER_TEXT_RE.test(makeTrimmed)
      : makeTrimmed.length > 0;

  const modelOk =
    policy.strictAlphaMakeModel !== false
      ? /[a-z0-9]/iu.test(modelTrimmed) && !PLACEHOLDER_TEXT_RE.test(modelTrimmed)
      : modelTrimmed.length > 0;

  const reasons = [...donor.reasons];

  if (vin === null) reasons.push("missing-or-invalid-native-identity");

  if (!yearOk || !makeOk || !modelOk) reasons.push("missing-native-year-make-model");

  if (
    reasons.length > 0 ||
    vin === null ||
    year === null ||
    yard.lat === null ||
    yard.lng === null
  ) {
    return VehicleResult.rejected(
      reasons[0] ?? "invalid-donor-row",
      fallbackObservedVin ?? undefined,
      {
        stockNumber: donor.stockNumber,
        partialVin: donor.vin.trim().length > 0 ? donor.vin.trim() : null,
        year,
        make: makeTrimmed.length > 0 ? makeTrimmed : null,
        model: modelTrimmed.length > 0 ? modelTrimmed : null,
      },
    );
  }

  const canonicalMake = normalizeCanonicalMake(donor.make);

  const baseVehicle: CensusVehicle = {
    source,
    vin,
    year,
    make: canonicalMake,
    model: donor.model,
    color: normalizeCanonicalColor(donor.color),
    stockNumber: donor.stockNumber,
    imageUrl: donor.imageUrl,
    availableDate: donor.availableDate ?? null,
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: yard.stateName,
    stateAbbr: yard.state,
    lat: yard.lat,
    lng: yard.lng,
    section: null,
    row: null,
    space: null,
    detailsUrl: donor.detailsUrl,
    partsUrl: null,
    pricesUrl: null,
    engine: donor.engine ?? null,
    trim: donor.trim ?? null,
    transmission: donor.transmission ?? null,
  };

  const vehicle: CensusVehicle =
    policy.includeSourceMake === true
      ? { ...baseVehicle, sourceMake: donor.sourceMake ?? null }
      : baseVehicle;

  return VehicleResult.accepted(vehicle);
}
