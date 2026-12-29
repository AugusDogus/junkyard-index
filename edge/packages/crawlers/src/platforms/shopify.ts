import {
  PageBody,
  Region,
  VehicleResult,
  YardService,
  documentedOverride,
  inventoryVin,
  inventoryVinWithCheckDigit,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  type CensusVehicle,
  type IngestionSource,
  type JsonValue,
  type PageRequest,
  type RawRowObservation,
  type RejectedRowObservation,
  type SiteConfig,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";

export interface ShopifyYardConfig {
  readonly code: string;
  readonly name: string;
  readonly operator: string | null;
  readonly address: string;
  readonly city: string;
  readonly state: string;
  readonly stateName?: string | undefined;
  readonly postalCode: string;
  readonly phone: string | null;
  readonly email: string | null;
  readonly lat: number;
  readonly lng: number;
  readonly websiteUrl: string;
  readonly initialMinimumCount: number;
}

export type ShopifyLimitsPreset = "shopify-12s" | "shopify-12s-8mb" | "shopify-2.5s";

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

const PLACEHOLDER_TEXT_RE = /^(?:unknown|n\/?a)$/iu;
const OPTIONAL_PLACEHOLDER_RE = /^(?:unknown|other|none|null|n\/?a|0+|undefined|[-?]+)$/iu;

function resolveYardDefinition(source: IngestionSource, cfg: ShopifyYardConfig): YardDefinition {
  const region = Region.fromAbbr(cfg.state);

  return {
    code: cfg.code,
    name: cfg.name,
    operator: cfg.operator,
    address: cfg.address,
    city: cfg.city,
    state: region?.abbr ?? cfg.state,
    stateName: cfg.stateName ?? region?.name ?? cfg.state,
    postalCode: cfg.postalCode,
    lat: cfg.lat,
    lng: cfg.lng,
    websiteUrl: cfg.websiteUrl,
    phone: cfg.phone,
    email: cfg.email,
    service: YardService.resolve(source, cfg.code),
    initialMinimumCount: cfg.initialMinimumCount,
  };
}

function buildShopifySiteConfig(baseUrl: string, preset: ShopifyLimitsPreset): SiteConfig {
  if (preset === "shopify-12s-8mb") {
    return {
      baseUrl,
      platform: "shopify",
      transport: "http",
      limits: {
        spacingMs: documentedOverride(
          12_000,
          "Shopify storefront rate-limit window requires a 12s gap between requests.",
        ),
        maxBodyBytes: documentedOverride(
          8 * 1024 * 1024,
          "Modern Muscle storefront vehicle JSON feed can grow up to 8 MiB.",
        ),
        maxPagesPerChunk: documentedOverride(
          12,
          "12 pages at 12s spacing fit comfortably inside the 180s chunk wall budget.",
        ),
      },
    };
  }

  if (preset === "shopify-2.5s") {
    return {
      baseUrl,
      platform: "shopify",
      transport: "http",
      limits: {
        spacingMs: documentedOverride(
          2_500,
          "Storefront HTML donor catalog uses a 2.5s request gap below Shopify throttling.",
        ),
        maxPagesPerChunk: documentedOverride(
          32,
          "32 pages at 2.5s spacing fit comfortably inside the 180s chunk wall budget.",
        ),
      },
    };
  }

  return {
    baseUrl,
    platform: "shopify",
    transport: "http",
    limits: {
      spacingMs: documentedOverride(
        12_000,
        "Shopify storefront rate-limit window requires a 12s gap between requests.",
      ),
      maxPagesPerChunk: documentedOverride(
        12,
        "12 pages at 12s spacing fit comfortably inside the 180s chunk wall budget.",
      ),
    },
  };
}

function makeShopifyPageRequest(input: {
  readonly key: string;
  readonly kind: PageRequest["kind"];
  readonly url: string;
  readonly expectedMime: PageRequest["expectedMime"];
  readonly yardCode: string;
  readonly deferrableStatuses?: readonly number[] | undefined;
}): PageRequest {
  return {
    key: input.key,
    kind: input.kind,
    url: input.url,
    method: "GET",
    expectedMime: input.expectedMime,
    followRedirects: false,
    deferrableStatuses: input.deferrableStatuses ?? [503],
    yardCode: input.yardCode,
  };
}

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
  options?: { readonly requireAlnum?: boolean | undefined },
): string | null {
  const trimmed = raw?.trim() ?? "";

  if (trimmed.length === 0 || trimmed.length > 200 || OPTIONAL_PLACEHOLDER_RE.test(trimmed)) {
    return null;
  }

  if (options?.requireAlnum === true && !/[a-z0-9]/iu.test(trimmed)) {
    return null;
  }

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

  const observedVin = inventoryVin(donor.vin, donor.year);

  const vin = policy.requireVinCheckDigit
    ? inventoryVinWithCheckDigit(donor.vin, donor.year)
    : observedVin;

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
    return VehicleResult.rejected(reasons[0] ?? "invalid-donor-row", observedVin ?? undefined, {
      stockNumber: donor.stockNumber,
      partialVin: donor.vin.trim().length > 0 ? donor.vin.trim() : null,
      year,
      make: makeTrimmed.length > 0 ? makeTrimmed : null,
      model: modelTrimmed.length > 0 ? modelTrimmed : null,
    });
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

export interface ShopifySingleCatalogConfig {
  readonly source: IngestionSource;
  readonly baseUrl: string;
  readonly limitsPreset: ShopifyLimitsPreset;
  readonly yard: ShopifyYardConfig;
  readonly ownerUrl: string;
  readonly catalogUrl: string;
  readonly catalogMime: "text/html" | "application/json";
  readonly validation?: ShopifyValidationPolicy | undefined;
  readonly parseOwner: (raw: string) => ShopifyOwnerCheck;
  readonly parseInventory: (raw: string) => ShopifyInventoryParseResult;
}

/**
 * Single-catalog Shopify yard source: validates the physical yard owner page,
 * then fetches and reconciles one complete HTML or JSON donor catalog.
 */
export function createShopifySingleCatalogSource(
  config: ShopifySingleCatalogConfig,
): SourceDefinition<ShopifyEmittedRow, undefined> {
  const yard = resolveYardDefinition(config.source, config.yard);
  const policy: ShopifyValidationPolicy = config.validation ?? { requireVinCheckDigit: true };

  const ownerReq = makeShopifyPageRequest({
    key: `${config.source}:owner`,
    kind: "owner-guard",
    url: config.ownerUrl,
    expectedMime: "text/html",
    yardCode: yard.code,
  });

  const catalogReq = makeShopifyPageRequest({
    key: `${config.source}:catalog`,
    kind: "listing",
    url: config.catalogUrl,
    expectedMime: config.catalogMime,
    yardCode: yard.code,
  });

  return {
    source: config.source,
    yards: { kind: "static", yards: [yard] },
    site: buildShopifySiteConfig(config.baseUrl, config.limitsPreset),
    start: () => ({ pages: [ownerReq], initialState: undefined }),
    read(page, body) {
      const raw = PageBody.readText(body);

      if (page.kind === "owner-guard") {
        const check = config.parseOwner(raw);

        return check.ok
          ? { next: [catalogReq] }
          : {
              yardGuardFailure: {
                yardCode: yard.code,
                reason: "owner-or-config-changed",
                detail: check.detail,
              },
            };
      }

      const parsed = config.parseInventory(raw);

      if (parsed.donors.length === 0) {
        return {
          empty: {
            kind: "transient-empty",
            reason: `${config.source} catalog returned 0 donor rows.`,
          },
        };
      }

      const fetchedYear = new Date(body.fetchedAt).getUTCFullYear();
      const resolved = resolveShopifyDonors(yard.code, parsed.donors, fetchedYear);

      return {
        cars: resolved.cars,
        rejected: resolved.rejected,
        claimedTotal:
          parsed.claimedTotal !== undefined
            ? { scope: "yard", count: parsed.claimedTotal }
            : undefined,
      };
    },
    toVehicle: (row, y) => defaultShopifyToVehicle(config.source, row, y, policy),
  };
}

export interface ShopifyPaginatedCatalogPage {
  readonly donors: readonly ShopifyDonorRow[];
  readonly partitionTotal: number;
  readonly lastPage: number;
  readonly next: { readonly partition: string; readonly page: number } | null;
}

export type ShopifyPaginatedCatalogState = {
  readonly partitionTotals: Readonly<
    Record<string, { readonly total: number; readonly lastPage: number }>
  >;
  readonly seenIds: readonly string[];
  readonly donors: readonly ShopifyDonorRow[];
};

export interface ShopifyPaginatedCatalogConfig {
  readonly source: IngestionSource;
  readonly baseUrl: string;
  readonly limitsPreset: ShopifyLimitsPreset;
  readonly yard: ShopifyYardConfig;
  readonly ownerUrl: string;
  readonly firstPartition: string;
  readonly pageMime: "application/json" | "text/html";
  readonly pageDeferrableStatuses?: readonly number[] | undefined;
  readonly pageUrl: (partition: string, page: number) => string;
  readonly validation?: ShopifyValidationPolicy | undefined;
  readonly parseOwner: (raw: string) => ShopifyOwnerCheck;
  readonly parsePage: (raw: string, partition: string, page: number) => ShopifyPaginatedCatalogPage;
}

function parsePartitionPageKey(
  source: string,
  key: string,
): { readonly partition: string; readonly page: number } | null {
  const prefix = `${source}:page:`;

  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const sep = rest.lastIndexOf(":");

  if (sep <= 0) return null;
  const partition = rest.slice(0, sep);
  const page = Number(rest.slice(sep + 1));

  return Number.isSafeInteger(page) && page >= 1 ? { partition, page } : null;
}

/**
 * Multi-page partitioned catalog Shopify source: verifies physical owner, then
 * walks all partitions/pages sequentially, checking partition total/page
 * stability and unique donor IDs before resolving conflicts and emitting once.
 */
export function createShopifyPaginatedCatalogSource(
  config: ShopifyPaginatedCatalogConfig,
): SourceDefinition<ShopifyEmittedRow, ShopifyPaginatedCatalogState> {
  const yard = resolveYardDefinition(config.source, config.yard);
  const policy: ShopifyValidationPolicy = config.validation ?? { requireVinCheckDigit: true };

  const ownerReq = makeShopifyPageRequest({
    key: `${config.source}:owner`,
    kind: "owner-guard",
    url: config.ownerUrl,
    expectedMime: "text/html",
    yardCode: yard.code,
  });

  const pageReq = (partition: string, page: number): PageRequest =>
    makeShopifyPageRequest({
      key: `${config.source}:page:${partition}:${page}`,
      kind: "listing",
      url: config.pageUrl(partition, page),
      expectedMime: config.pageMime,
      yardCode: yard.code,
      deferrableStatuses: config.pageDeferrableStatuses ?? [503],
    });

  return {
    source: config.source,
    yards: { kind: "static", yards: [yard] },
    site: buildShopifySiteConfig(config.baseUrl, config.limitsPreset),
    start: () => ({
      pages: [ownerReq],
      initialState: { partitionTotals: {}, seenIds: [], donors: [] },
    }),
    read(page, body, ctx) {
      const raw = PageBody.readText(body);

      if (page.kind === "owner-guard") {
        const check = config.parseOwner(raw);

        return check.ok
          ? { next: [pageReq(config.firstPartition, 1)] }
          : {
              yardGuardFailure: {
                yardCode: yard.code,
                reason: "owner-or-config-changed",
                detail: check.detail,
              },
            };
      }

      const coords = parsePartitionPageKey(config.source, page.key);

      if (coords === null) {
        throw new Error(`Unexpected ${config.source} page key "${page.key}".`);
      }

      const parsed = config.parsePage(raw, coords.partition, coords.page);
      const prevPartition = ctx.state.partitionTotals[coords.partition];

      if (
        prevPartition !== undefined &&
        (prevPartition.total !== parsed.partitionTotal ||
          prevPartition.lastPage !== parsed.lastPage)
      ) {
        throw new Error(
          `${config.source} ${coords.partition} partition totals drifted mid-crawl (${prevPartition.total} -> ${parsed.partitionTotal}).`,
        );
      }

      const seenSet = new Set(ctx.state.seenIds);
      const nextSeenIds = [...ctx.state.seenIds];

      for (const donor of parsed.donors) {
        if (seenSet.has(donor.id)) {
          throw new Error(
            `${config.source} repeated donor destination "${donor.id}" across pages.`,
          );
        }

        seenSet.add(donor.id);
        nextSeenIds.push(donor.id);
      }

      const nextTotals = {
        ...ctx.state.partitionTotals,
        [coords.partition]: { total: parsed.partitionTotal, lastPage: parsed.lastPage },
      };

      const allDonors = [...ctx.state.donors, ...parsed.donors];

      if (parsed.next !== null) {
        return {
          next: [pageReq(parsed.next.partition, parsed.next.page)],
          empty: { kind: "confirmed-empty" },
          state: { partitionTotals: nextTotals, seenIds: nextSeenIds, donors: allDonors },
        };
      }

      const totalClaimed = Object.values(nextTotals).reduce((sum, p) => sum + p.total, 0);
      const fetchedYear = new Date(body.fetchedAt).getUTCFullYear();
      const resolved = resolveShopifyDonors(yard.code, allDonors, fetchedYear);

      if (resolved.cars.length === 0 && resolved.rejected.length === 0) {
        return {
          empty: {
            kind: "transient-empty",
            reason: `${config.source} paginated catalog produced 0 active donor rows.`,
          },
          state: { partitionTotals: nextTotals, seenIds: [], donors: [] },
        };
      }

      return {
        cars: resolved.cars,
        rejected: resolved.rejected,
        claimedTotal: { scope: "yard", count: totalClaimed },
        state: { partitionTotals: nextTotals, seenIds: [], donors: [] },
      };
    },
    toVehicle: (row, y) => defaultShopifyToVehicle(config.source, row, y, policy),
  };
}

export type ShopifyCatalogCard = {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly meta: string;
};

export interface ShopifyCatalogDirectoryPage {
  readonly page: number;
  readonly lastPage: number;
  readonly total: number | null;
  readonly cards: readonly ShopifyCatalogCard[];
  readonly nextUrl: string | null;
}

export type ShopifyCatalogDetailState = {
  readonly expectedTotal: number | null;
  readonly expectedLastPage: number | null;
  readonly cards: readonly ShopifyCatalogCard[];
  readonly donors: readonly ShopifyDonorRow[];
};

export interface ShopifyCatalogDetailConfig {
  readonly source: IngestionSource;
  readonly baseUrl: string;
  readonly limitsPreset: ShopifyLimitsPreset;
  readonly yard: ShopifyYardConfig;
  readonly ownerUrl: string;
  readonly catalogUrl: string;
  readonly validation?: ShopifyValidationPolicy | undefined;
  readonly parseOwner: (raw: string) => ShopifyOwnerCheck;
  readonly parseCatalogPage: (raw: string, url: string) => ShopifyCatalogDirectoryPage;
  readonly parseDetail: (raw: string, card: ShopifyCatalogCard) => ShopifyDonorRow;
}

/**
 * Catalog-then-detail Shopify source (e.g. Alshned, oeM Garage): validates the
 * owner page, collects the complete ordered catalog frontier (single or
 * paginated), fetches each donor detail page, and resolves intra-yard conflicts
 * on the final donor page before emitting.
 */
export function createShopifyCatalogDetailSource(
  config: ShopifyCatalogDetailConfig,
): SourceDefinition<ShopifyEmittedRow, ShopifyCatalogDetailState> {
  const yard = resolveYardDefinition(config.source, config.yard);
  const policy: ShopifyValidationPolicy = config.validation ?? { requireVinCheckDigit: false };

  const ownerReq = makeShopifyPageRequest({
    key: `${config.source}:owner`,
    kind: "owner-guard",
    url: config.ownerUrl,
    expectedMime: "text/html",
    yardCode: yard.code,
  });

  const catalogReq = (url: string, pageNum: number): PageRequest =>
    makeShopifyPageRequest({
      key: `${config.source}:catalog:${pageNum}`,
      kind: "directory",
      url,
      expectedMime: "text/html",
      yardCode: yard.code,
    });

  const detailReq = (card: ShopifyCatalogCard, index: number): PageRequest =>
    makeShopifyPageRequest({
      key: `${config.source}:detail:${index}:${card.id}`,
      kind: "detail",
      url: card.url,
      expectedMime: "text/html",
      yardCode: yard.code,
    });

  return {
    source: config.source,
    yards: { kind: "static", yards: [yard] },
    site: buildShopifySiteConfig(config.baseUrl, config.limitsPreset),
    start: () => ({
      pages: [ownerReq],
      initialState: { expectedTotal: null, expectedLastPage: null, cards: [], donors: [] },
    }),
    read(page, body, ctx) {
      const raw = PageBody.readText(body);

      if (page.kind === "owner-guard") {
        const check = config.parseOwner(raw);

        return check.ok
          ? { next: [catalogReq(config.catalogUrl, 1)] }
          : {
              yardGuardFailure: {
                yardCode: yard.code,
                reason: "owner-or-config-changed",
                detail: check.detail,
              },
            };
      }

      if (page.kind === "directory") {
        const parsed = config.parseCatalogPage(raw, page.url);

        if (
          ctx.state.expectedTotal !== null &&
          parsed.total !== null &&
          ctx.state.expectedTotal !== parsed.total
        ) {
          throw new Error(
            `${config.source} catalog total drifted mid-pagination (${ctx.state.expectedTotal} -> ${parsed.total}).`,
          );
        }

        if (ctx.state.expectedLastPage !== null && ctx.state.expectedLastPage !== parsed.lastPage) {
          throw new Error(
            `${config.source} catalog lastPage drifted mid-pagination (${ctx.state.expectedLastPage} -> ${parsed.lastPage}).`,
          );
        }

        const existingIds = new Set(ctx.state.cards.map((c) => c.id));

        for (const card of parsed.cards) {
          if (existingIds.has(card.id)) {
            throw new Error(`${config.source} duplicate catalog card "${card.id}" across pages.`);
          }

          existingIds.add(card.id);
        }

        const allCards = [...ctx.state.cards, ...parsed.cards];
        const expectedTotal = ctx.state.expectedTotal ?? parsed.total;
        const expectedLastPage = ctx.state.expectedLastPage ?? parsed.lastPage;

        if (parsed.nextUrl !== null) {
          return {
            next: [catalogReq(parsed.nextUrl, parsed.page + 1)],
            state: {
              expectedTotal,
              expectedLastPage,
              cards: allCards,
              donors: ctx.state.donors,
            },
          };
        }

        if (parsed.page !== expectedLastPage) {
          throw new Error(
            `${config.source} catalog ended at page ${parsed.page} before lastPage ${expectedLastPage}.`,
          );
        }

        if (expectedTotal !== null && allCards.length !== expectedTotal) {
          throw new Error(
            `${config.source} catalog collected ${allCards.length} cards, expected ${expectedTotal}.`,
          );
        }

        if (allCards.length === 0) {
          return {
            empty: { kind: "transient-empty", reason: `${config.source} catalog had 0 cards.` },
          };
        }

        return {
          next: allCards.map((card, index) => detailReq(card, index)),
          state: {
            expectedTotal,
            expectedLastPage,
            cards: allCards,
            donors: [],
          },
        };
      }

      const detailPrefix = `${config.source}:detail:`;

      if (!page.key.startsWith(detailPrefix)) {
        throw new Error(`Unexpected ${config.source} detail page key "${page.key}".`);
      }

      const rest = page.key.slice(detailPrefix.length);
      const sep = rest.indexOf(":");
      const index = sep > 0 ? Number(rest.slice(0, sep)) : -1;
      const card = Number.isSafeInteger(index) ? ctx.state.cards[index] : undefined;

      if (card === undefined) {
        throw new Error(`Missing catalog card for ${config.source} detail "${page.key}".`);
      }

      const donor = config.parseDetail(raw, card);
      const donors = [...ctx.state.donors, donor];

      if (donors.length < ctx.state.cards.length) {
        return {
          empty: { kind: "confirmed-empty" },
          state: {
            expectedTotal: ctx.state.expectedTotal,
            expectedLastPage: ctx.state.expectedLastPage,
            cards: ctx.state.cards,
            donors,
          },
        };
      }

      const fetchedYear = new Date(body.fetchedAt).getUTCFullYear();
      const resolved = resolveShopifyDonors(yard.code, donors, fetchedYear);

      if (resolved.cars.length === 0 && resolved.rejected.length === 0) {
        return {
          empty: {
            kind: "transient-empty",
            reason: `${config.source} detail crawl produced 0 active donor rows.`,
          },
          state: {
            expectedTotal: ctx.state.expectedTotal,
            expectedLastPage: ctx.state.expectedLastPage,
            cards: [],
            donors: [],
          },
        };
      }

      return {
        cars: resolved.cars,
        rejected: resolved.rejected,
        state: {
          expectedTotal: ctx.state.expectedTotal,
          expectedLastPage: ctx.state.expectedLastPage,
          cards: [],
          donors: [],
        },
      };
    },
    toVehicle: (row, y) => defaultShopifyToVehicle(config.source, row, y, policy),
  };
}

export interface ShopifyProductsAggregateConfig<TAcc extends JsonValue> {
  readonly source: IngestionSource;
  readonly baseUrl: string;
  readonly limitsPreset: ShopifyLimitsPreset;
  readonly yard: ShopifyYardConfig;
  readonly maxPages: number;
  readonly pageUrl: (page: number) => string;
  readonly pageDeferrableStatuses?: readonly number[] | undefined;
  readonly validation: ShopifyValidationPolicy;
  readonly initialAcc: () => TAcc;
  readonly foldPage: (
    acc: TAcc,
    raw: string,
    page: number,
  ) => { readonly productCount: number; readonly acc: TAcc };
  readonly finalizeAcc: (acc: TAcc) => readonly ShopifyDonorRow[];
}

export type ShopifyProductsAggregateState<TAcc extends JsonValue> = {
  readonly productsProcessed: number;
  readonly acc: TAcc;
};

/**
 * Paginated Shopify `/products.json` parts-to-donor aggregator (e.g. J & J Auto
 * Wrecking): walks pages 1..N until an empty terminal page confirms the end of
 * the storefront catalog, then emits the deduplicated donor vehicles.
 */
export function createShopifyProductsAggregateSource<TAcc extends JsonValue>(
  config: ShopifyProductsAggregateConfig<TAcc>,
): SourceDefinition<ShopifyEmittedRow, ShopifyProductsAggregateState<TAcc>> {
  const yard = resolveYardDefinition(config.source, config.yard);

  const pageReq = (page: number): PageRequest =>
    makeShopifyPageRequest({
      key: `${config.source}:products:${page}`,
      kind: "listing",
      url: config.pageUrl(page),
      expectedMime: "application/json",
      yardCode: yard.code,
      deferrableStatuses: config.pageDeferrableStatuses ?? [503],
    });

  return {
    source: config.source,
    yards: { kind: "static", yards: [yard] },
    site: buildShopifySiteConfig(config.baseUrl, config.limitsPreset),
    start: () => ({
      pages: [pageReq(1)],
      initialState: { productsProcessed: 0, acc: config.initialAcc() },
    }),
    read(page, body, ctx) {
      const prefix = `${config.source}:products:`;

      if (!page.key.startsWith(prefix)) {
        throw new Error(`Unexpected ${config.source} page key "${page.key}".`);
      }

      const pageNumber = Number(page.key.slice(prefix.length));

      if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) {
        throw new Error(`Invalid ${config.source} page number in key "${page.key}".`);
      }

      const folded = config.foldPage(ctx.state.acc, PageBody.readText(body), pageNumber);

      if (folded.productCount === 0) {
        if (ctx.state.productsProcessed === 0) {
          return {
            empty: {
              kind: "transient-empty",
              reason: `${config.source} products.json page 1 returned 0 products.`,
            },
          };
        }

        const donors = config.finalizeAcc(folded.acc);
        const fetchedYear = new Date(body.fetchedAt).getUTCFullYear();
        const resolved = resolveShopifyDonors(yard.code, donors, fetchedYear);

        if (resolved.cars.length === 0 && resolved.rejected.length === 0) {
          return {
            empty: {
              kind: "transient-empty",
              reason: `${config.source} product aggregate produced 0 donor rows.`,
            },
            state: { productsProcessed: ctx.state.productsProcessed, acc: config.initialAcc() },
          };
        }

        return {
          cars: resolved.cars,
          rejected: resolved.rejected,
          state: { productsProcessed: ctx.state.productsProcessed, acc: config.initialAcc() },
        };
      }

      if (pageNumber >= config.maxPages) {
        throw new Error(
          `${config.source} exceeded ${config.maxPages} product pages without reaching an empty terminal page.`,
        );
      }

      return {
        next: [pageReq(pageNumber + 1)],
        empty: { kind: "confirmed-empty" },
        state: {
          productsProcessed: ctx.state.productsProcessed + folded.productCount,
          acc: folded.acc,
        },
      };
    },
    toVehicle: (row, y) => defaultShopifyToVehicle(config.source, row, y, config.validation),
  };
}
