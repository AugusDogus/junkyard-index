/**
 * Unified-engine multi-tenant URG IIS crawler (18 independent tenants / 19 yards
 * across direct HTTP, residential proxy, and Boat/Kernel browser transports).
 *
 * Reuses the shared HTML and route primitives from `urg-make-model-html.ts`
 * while adding multi-tenant isolation, incremental `priorRun` carry-forward
 * (with zero external R2 seed dependency), `lentini` two-yard seller attribution,
 * and the `norbs` <=30% unreadable-model retention rule.
 */

import {
  VehicleName,
  VehicleResult,
  documentedOverride,
  inventoryVinWithCheckDigit,
  normalizeCanonicalMake,
  type CensusVehicle,
  type PageRequest,
  type PriorRunSnapshot,
  type RawRowObservation,
  type ReadOutcome,
  type RejectedRowObservation,
  type SourceDefinition,
  type UnreadableSlice,
  type YardGuardFailure,
} from "../engine/public.ts";
import {
  assertNoContinuation,
  decodeHtmlText,
  decodeUrgRouteLabel,
  extractBalancedElements,
  extractSingleDiv,
  hasHtmlClass,
  parseIsoDate,
  parseOwnedUrl,
  readHtmlAttribute,
  verifyCompleteHtml,
} from "../platforms/urg-make-model-html.ts";
import {
  URGIIS_TENANTS,
  buildUrgiisYards,
  isBrokenUrgiisModelRoute,
  urgiisTenantModelRoute,
  urgiisTenantWireUrl,
  type UrgiisTenantConfig,
} from "../platforms/urgiis-tenants.ts";

export interface UrgiisRow {
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly stockNumber: string | null;
  readonly imageUrl: string | null;
  readonly availableDate: string | null;
  readonly detailsUrl: string;
}

type StoredControl = {
  readonly path: string;
  readonly label: string;
  readonly count: number;
};

type StoredModelMeta = {
  readonly makePath: string;
  readonly makeLabel: string;
  readonly modelPath: string;
  readonly modelLabel: string;
  readonly count: number;
};

type StoredArrivalCard = {
  readonly years: readonly string[];
  readonly titles: readonly string[];
  readonly vins: readonly string[];
  readonly inquiries: readonly string[];
  readonly destinations: readonly string[];
  readonly stock: string | null;
  readonly image: string | null;
  readonly date: string | null;
};

type StoredPendingDetail = {
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly stockNumber: string;
  readonly imageUrl: string | null;
  readonly availableDate: string | null;
  readonly detailUrl: string;
  readonly emittedDetailsUrl: string;
};

type StoredUnreadableModel = {
  readonly modelPath: string;
  readonly donorPrefix: string;
  readonly makeLabel: string;
  readonly modelLabel: string;
  readonly count: number;
  readonly reason: string;
};

type StoredPendingRecheck = {
  readonly yardCode: string;
  readonly sliceKeys: readonly string[];
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly stockNumber: string;
  readonly imageUrl: string | null;
  readonly availableDate: string | null;
  readonly detailUrl: string;
  readonly directDetailUrl: boolean;
};

type StoredUnreadableSlice = {
  readonly yardCode: string;
  readonly sliceKey: string;
  readonly make: string;
  readonly model: string;
  readonly reason: string;
  readonly badgeCount: number;
  readonly priorVehiclesIncomplete: boolean;
  readonly unresolvedCount: number;
  readonly confirmedDepartedVins: readonly string[];
};

type TenantCrawlState = {
  readonly startedAtDay: number | null;
  readonly makes: readonly StoredControl[];
  readonly pendingMenus: number;
  readonly pendingModels: number;
  readonly pendingRetries: number;
  readonly pendingDetails: number;
  readonly pendingRechecks: number;
  readonly rechecksPlanned: boolean;
  readonly recheckFailureStreak: number;
  readonly recheckBreakerTripped: boolean;
  readonly finalized: boolean;
  readonly makeBadgeTotal: number;
  readonly modelBadgeTotal: number;
  readonly coveredBadgeTotal: number;
  readonly observedCardTotal: number;
  readonly brokenRouteBadges: number;
  readonly unreadableBadges: number;
  readonly failureStreak: number;
  readonly arrivals: readonly StoredArrivalCard[];
  readonly consumedArrivals: readonly number[];
  readonly publishedModels: readonly {
    readonly makeLabel: string;
    readonly modelLabel: string;
    readonly donorPath: string;
  }[];
  readonly modelIndex: { readonly [key: string]: StoredModelMeta };
  readonly retryModels: readonly string[];
  readonly unreadableModels: readonly StoredUnreadableModel[];
  readonly pendingDetailCards: { readonly [key: string]: StoredPendingDetail };
  readonly pendingRecheckCards: { readonly [key: string]: StoredPendingRecheck };
  readonly unreadableSlicesPending: readonly StoredUnreadableSlice[];
  readonly acceptedByYard: { readonly [key: string]: number };
};

export type UrgiisState = {
  readonly tenants: { readonly [key: string]: TenantCrawlState };
};

const EMPTY_MODEL_MINIMUM = 2;
const UNREADABLE_MODEL_LIMIT_PERCENT = 30;
const MODEL_FAILURE_STREAK_LIMIT = 12;
const MODEL_MENU_COVERAGE_FLOOR = 0.95;
const READABLE_BADGE_COVERAGE_FLOOR = 0.9;
const PRIOR_MAKE_VEHICLE_COVERAGE_FLOOR = 0.85;
const PRIOR_MAKE_COUNT_COVERAGE_FLOOR = 0.8;
const PRIOR_INVENTORY_COVERAGE_FLOOR = 0.8;
const PRIOR_DISAPPEARED_MAKE_MIN_CARS = 10;
const PRIOR_DISAPPEARED_MAKES_TOTAL_FLOOR = 50;
const PRIOR_DISAPPEARED_MAKES_SHARE_FLOOR = 0.05;
const SHORT_PAGE_MIN_RATIO = 0.5;
const SHORT_PAGE_MIN_DEFICIT = 10;
const MAX_UNREADABLE_DETAIL_RECHECKS = 100;
const RECHECK_FAILURE_BREAKER_THRESHOLD = 3;
const DEFAULT_SWEEP_DAYS = 6;
const DAY_MS = 24 * 60 * 60 * 1_000;
const DEFERRABLE_STATUSES = [403, 500, 502, 503, 504] as const;

const UNUSABLE_VALUE_RE = /^(?:other|unknown|n\/?a|none|null|undefined|[-?]+)$/iu;
const ALNUM_RE = /[A-Z0-9]/iu;
const VIN_EMBEDDED_RE = /\b[A-HJ-NPR-Z0-9]{17}\b/giu;
const NO_RESULTS_RE = /No Results(?: Found)?[.\s]*Try Browsing Our Parts Or Search Again/iu;
const DETAIL_GONE_NO_RESULTS_RE = /No Results\.\.\s*Try Browsing Our Parts Or Search Again/iu;

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;

  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }

  return hash >>> 0;
}

const KNOWN_ARRIVALS_TITLES = new Set([
  "New Arrivals, Recycled Vehicles - Higgins Auto Parts",
  "Latest Used Auto Parts Arrivals",
  "Latest Used Auto Parts Arrivals | A-Z Auto Parts",
]);

function isUsableToken(raw: string): boolean {
  return ALNUM_RE.test(raw) && !UNUSABLE_VALUE_RE.test(raw);
}

function singleDistinct(values: readonly string[]): string {
  const distinct = new Set(values);

  return distinct.size === 1 ? (values[0] ?? "") : "";
}

function emptyTenantState(): TenantCrawlState {
  return {
    startedAtDay: null,
    makes: [],
    pendingMenus: 0,
    pendingModels: 0,
    pendingRetries: 0,
    pendingDetails: 0,
    pendingRechecks: 0,
    rechecksPlanned: false,
    recheckFailureStreak: 0,
    recheckBreakerTripped: false,
    finalized: false,
    makeBadgeTotal: 0,
    modelBadgeTotal: 0,
    coveredBadgeTotal: 0,
    observedCardTotal: 0,
    brokenRouteBadges: 0,
    unreadableBadges: 0,
    failureStreak: 0,
    arrivals: [],
    consumedArrivals: [],
    publishedModels: [],
    modelIndex: {},
    retryModels: [],
    unreadableModels: [],
    pendingDetailCards: {},
    pendingRecheckCards: {},
    unreadableSlicesPending: [],
    acceptedByYard: {},
  };
}

function clearTenantHeavyState(st: TenantCrawlState, finalized = true): TenantCrawlState {
  return {
    ...st,
    finalized,
    makes: [],
    arrivals: [],
    consumedArrivals: [],
    publishedModels: [],
    modelIndex: {},
    retryModels: [],
    unreadableModels: [],
    pendingDetailCards: {},
    pendingRecheckCards: {},
    unreadableSlicesPending: [],
  };
}

function holdTenantFailures(
  tenant: UrgiisTenantConfig,
  reason: YardGuardFailure["reason"],
  detail: string,
): readonly YardGuardFailure[] {
  return tenant.yards.map((y) => ({
    yardCode: y.code,
    reason,
    detail: `${tenant.code}: ${detail}`,
  }));
}

function tenantPrimaryYardCode(tenant: UrgiisTenantConfig): string {
  return tenant.yards[0]?.code ?? tenant.code;
}

function buildTenantRequest(
  tenant: UrgiisTenantConfig,
  params: {
    readonly key: string;
    readonly kind: PageRequest["kind"];
    readonly url: string;
    readonly slice?: PageRequest["slice"];
    readonly allowedStatuses?: readonly number[] | undefined;
    readonly deferrable?: boolean | undefined;
    readonly maxAttempts?: number | undefined;
  },
): PageRequest {
  const extraHeaders =
    tenant.cookie !== null
      ? { referer: `${tenant.origin}/`, cookie: tenant.cookie }
      : { referer: `${tenant.origin}/` };

  return {
    key: params.key,
    kind: params.kind,
    url: params.url,
    expectedMime: "text/html",
    followRedirects: false,
    timeoutMs: tenant.pageTimeoutMs,
    yardCode: tenantPrimaryYardCode(tenant),
    yardCodes: tenant.yards.length > 1 ? tenant.yards.map((y) => y.code) : undefined,
    transport: tenant.transport,
    originLane: tenant.originLane ?? `origin:${tenant.origin}`,
    extraHeaders,
    allowedStatuses:
      params.allowedStatuses !== undefined && params.allowedStatuses.length > 0
        ? [...params.allowedStatuses]
        : undefined,
    deferrableStatuses: params.deferrable === false ? undefined : [...DEFERRABLE_STATUSES],
    maxAttempts: params.maxAttempts,
    slice: params.slice,
  };
}

function parseUrgiisBrowsePath(
  raw: string,
  depth: 1 | 2,
  tenant: UrgiisTenantConfig,
): string | null {
  const parsed = parseOwnedUrl(raw, tenant.origin);

  if (parsed === null) return null;
  const parts = parsed.pathname.split("/").filter(Boolean);

  if (parts.length !== depth + 1 || parts[0] !== tenant.pathStyle) return null;

  return tenant.pathStyle === "used-parts" && depth === 1
    ? parsed.pathname.replace(/\/?$/u, "/")
    : parsed.pathname;
}

function hasAnyUrgIdDeclaration(raw: string): boolean {
  return /\bvar\s+urgid\s*=\s*(['"])(.*?)\1\s*;/gu.test(raw);
}

function parseUrgiisDirectory(
  html: string,
  tenant: UrgiisTenantConfig,
  parent?: StoredControl,
): readonly StoredControl[] {
  const regionHtml = extractSingleDiv(
    html,
    (tag) => readHtmlAttribute(tag, "id") === "iiscont",
    "#iiscont",
    { rejectNestedMatch: true },
  ).body;

  assertNoContinuation(regionHtml, { origin: tenant.origin, exemptGalleryCarousel: true });

  const menuHtml = extractSingleDiv(
    regionHtml,
    (tag) =>
      parent !== undefined
        ? readHtmlAttribute(tag, "id") === "menumodellist"
        : hasHtmlClass(tag, "iisMakesMenu"),
    parent !== undefined ? "#menumodellist" : ".iisMakesMenu",
  ).body;

  const anchors = extractBalancedElements(menuHtml, "a");
  const controls: StoredControl[] = [];
  const depth: 1 | 2 = parent !== undefined ? 2 : 1;

  for (const anchor of anchors) {
    const badges = extractBalancedElements(
      anchor.body,
      "span",
      (t) => hasHtmlClass(t, "badge") || hasHtmlClass(t, "aps-make-link__count"),
    );

    const countRaw = decodeHtmlText(badges[0]?.body ?? "");

    const labelSpans = extractBalancedElements(anchor.body, "span", (t) =>
      hasHtmlClass(t, "aps-make-link__label"),
    );

    const label =
      labelSpans.length > 0
        ? decodeHtmlText(labelSpans[0]?.body ?? "")
        : decodeHtmlText(
            anchor.body.replace(
              /(<span\b[^>]*>)[\s\S]*?<\/span\s*>/giu,
              (literal: string, spanTag: string) =>
                hasHtmlClass(spanTag, "badge") || hasHtmlClass(spanTag, "aps-make-link__count")
                  ? ""
                  : literal,
            ),
          );

    const href = readHtmlAttribute(anchor.tag, "href") ?? "";
    const path = parseUrgiisBrowsePath(href, depth, tenant);

    if (
      path === null ||
      label.length === 0 ||
      badges.length !== 1 ||
      !/^\d+$/u.test(countRaw) ||
      (parent !== undefined && !path.startsWith(`${parent.path.replace(/\/$/u, "")}/`))
    ) {
      throw new Error(`Invalid IIS directory control (${href}, ${label}, ${countRaw}).`);
    }

    controls.push({ path, label, count: Number(countRaw) });
  }

  const uniquePaths = new Set(controls.map((c) => c.path));

  if (controls.length === 0 || controls.length > 1_024 || uniquePaths.size !== controls.length) {
    throw new Error(
      `IIS directory empty, oversized, or duplicated (${controls.length} controls, ${uniquePaths.size} unique).`,
    );
  }

  return controls;
}

function isArrivalsListingOmitted(html: string): boolean {
  const tags: string[] = [];

  for (const [tag] of html.matchAll(/<[a-z][^>]*>/giu)) {
    if (
      /inquireModal|dev-table-filter|vehicleCount|card-deck|card-price|car-details|aps-la-card/iu.test(
        tag,
      )
    ) {
      tags.push(tag);
    }
  }

  const hasModal = tags.filter((tag) => readHtmlAttribute(tag, "id") === "inquireModal").length;

  const hasListing = tags.some((tag) => {
    const id = readHtmlAttribute(tag, "id") ?? "";

    return (
      id === "dev-table-filter" ||
      id === "vehicleCount" ||
      id === "filteredvehicleCount" ||
      hasHtmlClass(tag, "card-deck") ||
      hasHtmlClass(tag, "card-price") ||
      hasHtmlClass(tag, "car-details") ||
      hasHtmlClass(tag, "aps-la-card-premium") ||
      hasHtmlClass(tag, "aps-la-car-details")
    );
  });

  return hasModal === 1 && !hasListing;
}

interface ParsedUrgiisCards {
  readonly records: readonly StoredArrivalCard[];
  readonly nativeEmpty: boolean;
}

function parseUrgiisCards(
  html: string,
  tenant: UrgiisTenantConfig,
  surface: "model" | "arrivals",
): ParsedUrgiisCards {
  const regionHtml =
    surface === "model"
      ? extractSingleDiv(html, (tag) => readHtmlAttribute(tag, "id") === "iiscont", "#iiscont", {
          rejectNestedMatch: true,
        }).body
      : html;

  if (surface === "arrivals") {
    const titles = extractBalancedElements(regionHtml, "title");
    const title = decodeHtmlText(titles[0]?.body ?? "");

    if (
      titles.length !== 1 ||
      (!KNOWN_ARRIVALS_TITLES.has(title) &&
        !/\b(?:recent|latest)(?: vehicle)? arrivals\b/iu.test(title))
    ) {
      throw new Error(`IIS native arrivals title missing or changed ("${title}").`);
    }
  }

  assertNoContinuation(regionHtml, { origin: tenant.origin, exemptGalleryCarousel: true });

  const premium = extractBalancedElements(regionHtml, "div", (t) =>
    hasHtmlClass(t, "aps-la-card-premium"),
  );

  const isPremium = premium.length > 0;

  const blocks = isPremium
    ? premium
    : extractBalancedElements(regionHtml, "div", (t) => hasHtmlClass(t, "card-price"));

  const empty =
    NO_RESULTS_RE.test(decodeHtmlText(regionHtml)) ||
    (surface === "arrivals" && isArrivalsListingOmitted(regionHtml));

  if ((blocks.length === 0 && !empty) || (blocks.length > 0 && empty)) {
    throw new Error("IIS donor cards missing or contradict explicit empty result.");
  }

  if (blocks.length >= 500) {
    throw new Error(`IIS native 500-card boundary reached (${blocks.length} cards).`);
  }

  const detailsClass = isPremium ? "aps-la-car-details" : "car-details";

  const detailsCount = extractBalancedElements(regionHtml, "div", (t) =>
    hasHtmlClass(t, detailsClass),
  ).length;

  if (detailsCount !== blocks.length) {
    throw new Error(`IIS card/details count mismatch (${blocks.length} vs ${detailsCount}).`);
  }

  const records = blocks.map(({ body }): StoredArrivalCard => {
    const details = extractSingleDiv(
      body,
      (t) => hasHtmlClass(t, detailsClass),
      `.${detailsClass}`,
    ).body;

    const fields = new Map<string, string[]>();

    const add = (label: string, value: string) => {
      const key = decodeHtmlText(label)
        .replace(/\s*:\s*$/u, "")
        .toLowerCase();

      const val = decodeHtmlText(value);
      const list = fields.get(key);

      if (list === undefined) fields.set(key, [val]);
      else list.push(val);
    };

    for (const m of details.matchAll(
      /<(?:b|strong)\b[^>]*>([\s\S]*?)<\/(?:b|strong)\s*>([\s\S]*?)<br\s*\/?\s*>/giu,
    )) {
      add(m[1] ?? "", m[2] ?? "");
    }

    if (isPremium) {
      for (const stat of extractBalancedElements(details, "div", (t) =>
        hasHtmlClass(t, "aps-la-stat-premium"),
      )) {
        const lbl = extractBalancedElements(stat.body, "div", (t) =>
          hasHtmlClass(t, "aps-la-stat-label"),
        )[0]?.body;

        const val = extractBalancedElements(stat.body, "div", (t) =>
          hasHtmlClass(t, "aps-la-stat-value"),
        )[0]?.body;

        add(lbl ?? "", val ?? "");
      }

      for (const y of extractBalancedElements(details, "div", (t) =>
        hasHtmlClass(t, "aps-la-right-val-premium"),
      )) {
        const txt = decodeHtmlText(y.body);

        if (txt.startsWith("Year")) add("year", txt.replace(/^Year\s*/u, ""));
      }

      for (const tEl of extractBalancedElements(details, "h3", (t) =>
        hasHtmlClass(t, "aps-la-title-premium"),
      )) {
        add("make/model", tEl.body);
      }

      for (const vEl of extractBalancedElements(details, "p", (t) =>
        hasHtmlClass(t, "aps-la-subtitle-premium--vin"),
      )) {
        add("vin", decodeHtmlText(vEl.body).replace(/^VIN\s*:\s*/iu, ""));
      }
    }

    if (!fields.has("vin")) {
      const m = /\bVin\s*:\s*([^ ]*)/iu.exec(decodeHtmlText(details));

      if (m !== null) add("vin", m[1] ?? "");
    }

    const optional = (label: string): string | null => {
      const vals = [...new Set(fields.get(label) ?? [])].filter((v) => v.length > 0);

      return vals.length === 1 ? (vals[0] ?? null) : null;
    };

    const destinations = extractBalancedElements(body, "a")
      .filter(
        (a) =>
          /^See (?:Photos & )?Parts\b/iu.test(decodeHtmlText(a.body)) ||
          hasHtmlClass(a.tag, "aps-la-card-link-premium") ||
          hasHtmlClass(a.tag, "aps-la-parts-btn"),
      )
      .map((a) => URL.parse(readHtmlAttribute(a.tag, "href") ?? "", tenant.origin)?.href ?? "");

    const inquiries: string[] = [];

    for (const [elTag] of body.matchAll(/<[^/!][^>]*>/gu)) {
      try {
        const val = readHtmlAttribute(elTag, "data-vehicle");

        if (val !== null) inquiries.push(val);
      } catch {
        // Ignore malformed non-identity attributes.
      }
    }

    const cardImg = extractBalancedElements(body, "div", (t) => hasHtmlClass(t, "card-img"))[0]
      ?.body;

    const imgRegion = cardImg ?? body;
    const firstImgTag = [...imgRegion.matchAll(/<img\b[^>]*>/giu)][0]?.[0];
    let image: string | null = null;

    if (firstImgTag !== undefined) {
      try {
        image = readHtmlAttribute(firstImgTag, "data-src") ?? readHtmlAttribute(firstImgTag, "src");
      } catch {
        image = null;
      }
    }

    return {
      years: fields.get("year") ?? [],
      titles: fields.get("make/model") ?? [],
      vins: fields.get("vin") ?? [],
      inquiries,
      destinations,
      stock: optional("stock") ?? optional("stock #"),
      image,
      date: optional("enter date"),
    };
  });

  return { records, nativeEmpty: empty };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function hasAlphaNumToken(haystack: string, needle: string): boolean {
  return (
    needle.length > 0 &&
    new RegExp(`(?<![A-Za-z0-9])${escapeRegex(needle)}(?![A-Za-z0-9])`, "iu").test(haystack)
  );
}

function hasYearToken(haystack: string, year: string): boolean {
  return year.length > 0 && new RegExp(`(?<!\\d)${escapeRegex(year)}(?!\\d)`, "u").test(haystack);
}

function parseUrgiisDetailPresence(
  html: string,
  expected: { readonly stock: string; readonly year: string; readonly vin: string },
): "listed" | "gone" | "inconclusive" {
  const inputs = [...html.matchAll(/<input\b[^>]*>/giu)].map(([tag]) => tag);

  const inputValues = (name: string): readonly string[] =>
    inputs.flatMap((tag) => {
      try {
        return readHtmlAttribute(tag, "name") === name
          ? [readHtmlAttribute(tag, "value") ?? ""]
          : [];
      } catch {
        return [];
      }
    });

  const stocks = inputValues("stockno");
  const years = inputValues("yearin");
  const expectedVin = expected.vin.trim().toUpperCase();

  if (stocks.length > 0 || years.length > 0) {
    let observedVins: string[];

    try {
      observedVins = extractBalancedElements(html, "li", (tag) =>
        hasHtmlClass(tag, "iispartpagevin"),
      )
        .map(({ body }) =>
          decodeHtmlText(body)
            .replace(/^VIN\s*:\s*/iu, "")
            .trim()
            .toUpperCase(),
        )
        .filter((v) => v.length > 0);
    } catch {
      return "inconclusive";
    }

    if (
      stocks.length === 0 ||
      years.length === 0 ||
      stocks.some((s) => s !== expected.stock) ||
      years.some((y) => y !== expected.year) ||
      observedVins.some((v) => v !== expectedVin)
    ) {
      return "inconclusive";
    }

    return "listed";
  }

  if (DETAIL_GONE_NO_RESULTS_RE.test(decodeHtmlText(html))) return "gone";

  let container: string;

  try {
    container = extractSingleDiv(
      html,
      (tag) => readHtmlAttribute(tag, "id") === "iiscont",
      "#iiscont",
    ).body;
  } catch {
    return "inconclusive";
  }

  const hasPartsSurface =
    /<[a-z][^>]*\bid\s*=\s*["']products["'][^>]*>/iu.test(container) ||
    /<div\b[^>]*\bclass\s*=\s*["'][^"']*\biisnopartsmatching\b[^"']*["'][^>]*>/iu.test(container) ||
    /<table\b[^>]*\bid\s*=\s*["']large["'][^>]*>/iu.test(container);

  if (!hasPartsSurface) return "inconclusive";

  try {
    const headings = extractBalancedElements(container, "h1")
      .map(({ body }) => decodeHtmlText(body))
      .filter((t) => t.length > 0);

    const activeBreadcrumbs = extractBalancedElements(
      container,
      "li",
      (tag) => hasHtmlClass(tag, "breadcrumb-item") && hasHtmlClass(tag, "active"),
    )
      .map(({ body }) => decodeHtmlText(body))
      .filter((t) => t.length > 0);

    const observedVins = extractBalancedElements(container, "li", (tag) =>
      hasHtmlClass(tag, "iispartpagevin"),
    )
      .map(({ body }) =>
        decodeHtmlText(body)
          .replace(/^VIN\s*:\s*/iu, "")
          .trim()
          .toUpperCase(),
      )
      .filter((v) => v.length > 0);

    if (headings.length === 0 && activeBreadcrumbs.length === 0) return "inconclusive";

    const headingMatches =
      headings.length > 0 &&
      headings.some((h) => hasYearToken(h, expected.year) && hasAlphaNumToken(h, expected.stock));

    const breadcrumbConflicts = activeBreadcrumbs.some(
      (crumb) => crumb.toUpperCase() !== expected.stock.toUpperCase(),
    );

    const vinConflicts = observedVins.some((v) => v !== expectedVin);

    return headingMatches && !breadcrumbConflicts && !vinConflicts ? "listed" : "inconclusive";
  } catch {
    return "inconclusive";
  }
}

function parseUrgiisDetailSeller(
  html: string,
  tenant: UrgiisTenantConfig,
  expected: { readonly stock: string; readonly year: string; readonly vin: string },
): string | null {
  if (tenant.sellerYards === undefined) return null;

  const inputs = [...html.matchAll(/<input\b[^>]*>/giu)].map(([tag]) => tag);

  const inputValues = (name: string): readonly string[] =>
    inputs.flatMap((tag) => {
      try {
        return readHtmlAttribute(tag, "name") === name
          ? [readHtmlAttribute(tag, "value") ?? ""]
          : [];
      } catch {
        return [];
      }
    });

  const allEqual = (name: string, target: string) => {
    const supplied = inputValues(name);

    return supplied.length > 0 && supplied.every((v) => v === target);
  };

  if (!allEqual("stockno", expected.stock) || !allEqual("yearin", expected.year)) return null;

  const vins = extractBalancedElements(html, "li", (tag) => hasHtmlClass(tag, "iispartpagevin"))
    .map(({ body }) =>
      decodeHtmlText(body)
        .replace(/^VIN\s*:\s*/iu, "")
        .trim()
        .toUpperCase(),
    )
    .filter((v) => v.length > 0);

  if (vins.some((v) => v !== expected.vin.trim().toUpperCase())) return null;

  const sellers = inputValues("sellingurgid");

  const prefixes = extractBalancedElements(html, "li", (tag) => hasHtmlClass(tag, "iis-lisku")).map(
    ({ body }) => /^SKU:\s*([A-Z]{2}\d{2})\d+$/u.exec(decodeHtmlText(body))?.[1] ?? null,
  );

  if (sellers.length === 0 || prefixes.length === 0 || prefixes.some((p) => p === null)) {
    return null;
  }

  const claims = new Set<string>();

  for (const s of sellers) claims.add(s);

  for (const p of prefixes) {
    if (p !== null) claims.add(p);
  }

  const only = [...claims][0];

  return only !== undefined && claims.size === 1 && Object.hasOwn(tenant.sellerYards, only)
    ? (tenant.sellerYards[only] ?? null)
    : null;
}

interface AssessedUrgiisCard {
  readonly kind: "excluded" | "evaluated";
  readonly foreignSpill: boolean;
  readonly record: StoredArrivalCard;
  readonly validVinClaims: readonly string[];
  readonly vin: string | null;
  readonly year: number | null;
  readonly make: string;
  readonly model: string;
  readonly leaf: string;
  readonly destination: string | null;
  readonly imageUrl: string | null;
  readonly availableDate: string | null;
  readonly identitySignature: string;
  readonly reasons: readonly string[];
}

function validateCloudfrontImage(raw: string | null): string | null {
  if (raw === null) return null;
  const parsed = URL.parse(raw);

  return parsed !== null &&
    parsed.origin === "https://da8h1v3w8q6n5.cloudfront.net" &&
    parsed.search.length === 0 &&
    parsed.hash.length === 0 &&
    parsed.username.length === 0 &&
    parsed.password.length === 0 &&
    /\.(?:jpe?g|png|webp)$/iu.test(parsed.pathname)
    ? parsed.href
    : null;
}

interface PublishedModelsIndex {
  readonly byPrefix: ReadonlyMap<
    string,
    { readonly makeLabel: string; readonly modelLabel: string }
  >;
  readonly makeLabelsDesc: readonly string[];
}

function buildPublishedModelsIndex(
  publishedModels: readonly {
    readonly makeLabel: string;
    readonly modelLabel: string;
    readonly donorPath: string;
  }[],
): PublishedModelsIndex {
  const byPrefix = new Map<string, { readonly makeLabel: string; readonly modelLabel: string }>();
  const makeSet = new Set<string>();

  for (const m of publishedModels) {
    byPrefix.set(m.donorPath.replace(/\/$/u, ""), {
      makeLabel: m.makeLabel,
      modelLabel: m.modelLabel,
    });
    makeSet.add(m.makeLabel);
  }

  return {
    byPrefix,
    makeLabelsDesc: [...makeSet].sort((a, b) => b.length - a.length),
  };
}

function assessUrgiisCard(
  record: StoredArrivalCard,
  context:
    | { readonly kind: "arrivals" }
    | {
        readonly kind: "model";
        readonly makeLabel: string;
        readonly modelLabel: string;
        readonly donorPath: string;
      },
  tenant: UrgiisTenantConfig,
  publishedIndex: PublishedModelsIndex,
): AssessedUrgiisCard {
  if (
    record.stock !== null &&
    tenant.placeholderStocks.includes(record.stock) &&
    !record.vins.some((v) => v.trim().length > 0) &&
    !record.inquiries.some((q) => /\bVIN\b[\s:]*[A-Z0-9]/iu.test(q)) &&
    record.image?.includes("cloudfront.net/") !== true
  ) {
    return {
      kind: "excluded",
      foreignSpill: false,
      record,
      validVinClaims: [],
      vin: null,
      year: null,
      make: "",
      model: "",
      leaf: "",
      destination: null,
      imageUrl: null,
      availableDate: null,
      identitySignature: "",
      reasons: [],
    };
  }

  const photoCode =
    record.image !== null
      ? /^https:\/\/da8h1v3w8q6n5\.cloudfront\.net\/([^/]+)\/images\//u.exec(record.image)?.[1]
      : undefined;

  if (photoCode !== undefined && !tenant.photoCodes.includes(photoCode)) {
    return {
      kind: "evaluated",
      foreignSpill: true,
      record,
      validVinClaims: [],
      vin: null,
      year: null,
      make: "",
      model: "",
      leaf: "",
      destination: null,
      imageUrl: null,
      availableDate: null,
      identitySignature: "",
      reasons: ["foreign-supplier-photo"],
    };
  }

  const years = [...record.years];
  const vins = [...record.vins];
  const makeModels: string[] = [];
  const rawYear = singleDistinct(record.years);
  const rawVin = singleDistinct(record.vins);
  const title = singleDistinct(record.titles);
  const destinations = [...new Set(record.destinations)];

  const url =
    destinations.length === 1 ? parseOwnedUrl(destinations[0] ?? "", tenant.origin) : null;

  const parts = url?.pathname.split("/") ?? [];
  const modelPrefix = parts.slice(0, 4).join("/");
  const known = publishedIndex.byPrefix.get(modelPrefix);

  const publishedParent = publishedIndex.makeLabelsDesc.find(
    (label) => title.startsWith(`${label} `) || title === label,
  );

  const make =
    context.kind === "model"
      ? context.makeLabel
      : (known?.makeLabel ??
        (parts[2] !== undefined && parts[2].length > 0
          ? decodeUrgRouteLabel(parts[2])
          : (publishedParent ?? "")));

  const arrivalLeaf = record.inquiries.includes(
    `${rawYear} ${make} ${title} - VIN ${rawVin}`.trim(),
  )
    ? title
    : title.startsWith(`${make} `)
      ? title.slice(make.length).trim()
      : "";

  const leaf = context.kind === "model" ? context.modelLabel : (known?.modelLabel ?? arrivalLeaf);
  const full = `${make} ${leaf}`;

  const titleOk =
    title === full || (title === leaf && (leaf === make || leaf.startsWith(`${make} `)));

  const model =
    titleOk && title.startsWith(`${make} `)
      ? title.slice(make.length).trim()
      : titleOk && title === make && leaf === make
        ? leaf
        : "";

  const hasIdentity = isUsableToken(make) && isUsableToken(model);

  const inquiryModel = hasIdentity
    ? model
    : leaf.startsWith(`${make} `)
      ? leaf.slice(make.length).trim()
      : leaf;

  const inquiryIdentity =
    isUsableToken(make) && isUsableToken(inquiryModel)
      ? JSON.stringify([make, inquiryModel, leaf])
      : null;

  const comparableYmm = isUsableToken(make) && isUsableToken(leaf);

  if (comparableYmm) {
    for (const claim of record.titles) {
      makeModels.push(hasIdentity && claim === title ? JSON.stringify([make, model, leaf]) : claim);
    }
  }

  for (const inquiry of record.inquiries) {
    const claim = /^(\d{4})\s+(.*?)\s+-\s+VIN\s*(.*)$/u.exec(inquiry);

    if (claim !== null) {
      years.push(claim[1] ?? "");
      vins.push(claim[3] ?? "");

      if (comparableYmm) {
        makeModels.push(
          claim[2] === full && inquiryIdentity !== null ? inquiryIdentity : (claim[2] ?? ""),
        );
      }
    }

    for (const found of inquiry.matchAll(VIN_EMBEDDED_RE)) {
      vins.push(found[0]);
    }
  }

  const validVinSet = new Set<string>();

  for (const val of vins) {
    const embedded = [...val.matchAll(VIN_EMBEDDED_RE)].map((m) => m[0]);

    for (const candidate of [val, ...embedded]) {
      for (const y of ["", ...years]) {
        const canonical = inventoryVinWithCheckDigit(candidate, y);

        if (canonical !== null) validVinSet.add(canonical);
      }
    }
  }

  const validVinClaims = [...validVinSet].sort();
  const reasons: string[] = [];

  const year =
    /^\d{4}$/u.test(rawYear) && Number(rawYear) >= 1886 && Number(rawYear) <= 2100
      ? Number(rawYear)
      : null;

  const vin = inventoryVinWithCheckDigit(rawVin, rawYear);

  if (year === null) reasons.push("missing-or-invalid-native-year");

  if (vin === null) reasons.push("missing-or-invalid-native-vin");

  if (!titleOk || !hasIdentity || record.titles.some((v) => v !== title)) {
    reasons.push("native-parent-leaf-title-mismatch");
  }

  if (record.inquiries.some((v) => v !== `${rawYear} ${full} - VIN ${rawVin}`.trim())) {
    reasons.push("native-inquiry-identity-mismatch");
  }

  const expectedPath =
    context.kind === "model" ? context.donorPath.replace(/\/$/u, "") : modelPrefix;

  if (
    url === null ||
    parts.length !== 6 ||
    parts[1] !== tenant.pathStyle ||
    parts[4] === undefined ||
    parts[4].length === 0 ||
    parts[4] !== record.stock ||
    parts[5] !== rawYear ||
    modelPrefix !== expectedPath
  ) {
    reasons.push("native-donor-destination-missing-conflicting-or-unowned");
  }

  if (
    [years, vins, makeModels].some((claims) => new Set(claims.filter((c) => c.length > 0)).size > 1)
  ) {
    reasons.push("conflicting-native-required-claims");
  }

  const destination = url !== null && destinations.length === 1 ? url.href : null;
  const canonicalMake = hasIdentity ? normalizeCanonicalMake(make) : "";

  return {
    kind: "evaluated",
    foreignSpill: false,
    record,
    validVinClaims,
    vin,
    year,
    make: canonicalMake,
    model,
    leaf,
    destination,
    imageUrl: validateCloudfrontImage(record.image),
    availableDate: parseIsoDate(record.date),
    identitySignature: JSON.stringify([rawYear, make, model, destination]),
    reasons,
  };
}

function sameCarOtherMakeDestination(arrivalDest: string, modelDest: string): boolean {
  const a = URL.parse(arrivalDest);
  const m = URL.parse(modelDest);

  if (a === null || m === null || a.origin !== m.origin) return false;
  const ap = a.pathname.split("/");
  const mp = m.pathname.split("/");

  return ap.length === mp.length && ap.every((seg, i) => (i === 2 ? seg !== mp[2] : seg === mp[i]));
}

interface IndexedPriorTenant {
  readonly vehicles: readonly CensusVehicle[];
  readonly byDonorPrefix: ReadonlyMap<string, readonly CensusVehicle[]>;
  readonly yardByVinDetail: ReadonlyMap<string, string>;
  readonly yardByVin: ReadonlyMap<string, string>;
  readonly yardByStock: ReadonlyMap<string, string>;
}

const EMPTY_INDEXED_PRIOR: IndexedPriorTenant = {
  vehicles: [],
  byDonorPrefix: new Map(),
  yardByVinDetail: new Map(),
  yardByVin: new Map(),
  yardByStock: new Map(),
};

const priorTenantCache = new WeakMap<PriorRunSnapshot, Map<string, IndexedPriorTenant>>();

function getIndexedPriorForTenant(
  tenant: UrgiisTenantConfig,
  priorRun: PriorRunSnapshot | undefined,
): IndexedPriorTenant {
  if (priorRun?.priorVehiclesByYard === undefined) return EMPTY_INDEXED_PRIOR;

  let perSnapshot = priorTenantCache.get(priorRun);

  if (perSnapshot === undefined) {
    perSnapshot = new Map();
    priorTenantCache.set(priorRun, perSnapshot);
  }

  const cached = perSnapshot.get(tenant.code);

  if (cached !== undefined) return cached;

  const vehicles: CensusVehicle[] = [];
  const byDonorPrefix = new Map<string, CensusVehicle[]>();
  const yardByVinDetail = new Map<string, string>();
  const yardByVin = new Map<string, string>();
  const yardByStock = new Map<string, string>();

  for (const y of tenant.yards) {
    const list = priorRun.priorVehiclesByYard.get(y.code);

    if (list === undefined) continue;

    for (const v of list) {
      vehicles.push(v);

      if (!yardByVin.has(v.vin)) yardByVin.set(v.vin, v.locationCode);

      if (v.stockNumber !== null && !yardByStock.has(v.stockNumber)) {
        yardByStock.set(v.stockNumber, v.locationCode);
      }

      if (v.detailsUrl !== null) {
        yardByVinDetail.set(`${v.vin}::${v.detailsUrl}`, v.locationCode);
        const parsed = URL.parse(v.detailsUrl);

        if (parsed !== null && parsed.origin === tenant.origin) {
          const segs = parsed.pathname.split("/").filter(Boolean);

          if (segs.length === 5 && segs[0] === tenant.pathStyle) {
            const prefix = `/${segs[0]}/${segs[1]}/${segs[2]}`;
            const bucket = byDonorPrefix.get(prefix);

            if (bucket === undefined) byDonorPrefix.set(prefix, [v]);
            else bucket.push(v);
          }
        }
      }
    }
  }

  const built: IndexedPriorTenant = {
    vehicles,
    byDonorPrefix,
    yardByVinDetail,
    yardByVin,
    yardByStock,
  };

  perSnapshot.set(tenant.code, built);

  return built;
}

function getPriorForTenant(
  tenant: UrgiisTenantConfig,
  priorRun: PriorRunSnapshot | undefined,
): readonly CensusVehicle[] {
  return getIndexedPriorForTenant(tenant, priorRun).vehicles;
}

function findPriorForDonorPrefix(
  indexedPrior: IndexedPriorTenant,
  donorPrefix: string,
): readonly CensusVehicle[] {
  return indexedPrior.byDonorPrefix.get(donorPrefix) ?? [];
}

function arrivalTargetsModel(
  card: StoredArrivalCard,
  origin: string,
  donorPrefix: string,
  makeLabel: string,
  modelLabel: string,
): boolean {
  const fullPrefix = `${origin}${donorPrefix}/`;

  if (card.destinations.some((d) => d.startsWith(fullPrefix))) return true;

  const fullTitle = `${makeLabel} ${modelLabel}`;

  return card.titles.some(
    (t) =>
      t === fullTitle ||
      (t === modelLabel && (modelLabel === makeLabel || modelLabel.startsWith(`${makeLabel} `))),
  );
}

function isPriorCarCarrySafe(
  v: CensusVehicle,
  tenant: UrgiisTenantConfig,
  donorPrefix: string,
): boolean {
  if (v.detailsUrl === null || v.stockNumber === null) return false;

  if (inventoryVinWithCheckDigit(v.vin, String(v.year)) !== v.vin) return false;

  const parsed = parseOwnedUrl(v.detailsUrl, tenant.origin);

  if (parsed === null) return false;

  const parts = parsed.pathname.split("/");

  if (parts.length !== 6 || parts.slice(0, 4).join("/") !== donorPrefix) return false;

  let decodedStock: string;

  try {
    decodedStock = decodeURIComponent(parts[4] ?? "");
  } catch {
    return false;
  }

  return decodedStock === v.stockNumber && parts[5] === String(v.year);
}

function sliceModelIdentityKey(make: string, model: string): string | null {
  const mk = VehicleName.makeKey(make);

  if (!mk) return null;

  const trimmedMake = make.trim();
  const trimmedModel = model.trim();

  const stripped =
    trimmedMake.length > 0 && trimmedModel.toUpperCase().startsWith(`${trimmedMake.toUpperCase()} `)
      ? trimmedModel.slice(trimmedMake.length).trim()
      : trimmedModel;

  const md = VehicleName.modelKey(make, stripped) ?? VehicleName.modelKey(make, trimmedModel);

  return md ? `${mk}\0${md}` : null;
}

function matchPriorVehiclesForSlice(
  yardVehicles: readonly CensusVehicle[],
  tenant: UrgiisTenantConfig,
  donorPrefix: string,
  makeLabel: string,
  modelLabel: string,
  readModelKeys: ReadonlySet<string>,
): readonly CensusVehicle[] {
  const fullPrefix = `${tenant.origin}${donorPrefix}/`;

  const arrivalsUrl =
    tenant.arrivalsPath !== null ? `${tenant.origin}${tenant.arrivalsPath}` : null;

  const sliceMakeKey = VehicleName.makeKey(makeLabel);
  const targetModelKey = sliceModelIdentityKey(makeLabel, modelLabel);

  return yardVehicles.filter((v) => {
    if (v.detailsUrl?.startsWith(fullPrefix) === true) return true;

    const isNonModelUrl =
      v.detailsUrl === null ||
      v.detailsUrl.trim().length === 0 ||
      (arrivalsUrl !== null && v.detailsUrl.trim() === arrivalsUrl);

    if (!isNonModelUrl || !sliceMakeKey) return false;

    const vMakeKey = VehicleName.makeKey(v.make);

    const vSourceMakeKey =
      v.sourceMake !== null && v.sourceMake !== undefined && v.sourceMake.trim().length > 0
        ? VehicleName.makeKey(v.sourceMake)
        : null;

    if (vMakeKey !== sliceMakeKey && vSourceMakeKey !== sliceMakeKey) return false;

    const primaryKey = sliceModelIdentityKey(v.make, v.model);

    const sourceKey =
      vSourceMakeKey !== null ? sliceModelIdentityKey(v.sourceMake ?? "", v.model) : null;

    if (
      targetModelKey !== null &&
      (primaryKey === targetModelKey || sourceKey === targetModelKey)
    ) {
      return true;
    }

    const matchedReadModel =
      (primaryKey !== null && readModelKeys.has(primaryKey)) ||
      (sourceKey !== null && readModelKeys.has(sourceKey));

    return !matchedReadModel;
  });
}

interface RecheckDetailTarget {
  readonly url: string;
  readonly directDetailUrl: boolean;
}

function buildRecheckDetailUrl(
  pv: CensusVehicle,
  tenant: UrgiisTenantConfig,
  donorPrefix: string,
  makeLabel: string,
  modelLabel: string,
): RecheckDetailTarget | null {
  if (pv.detailsUrl !== null) {
    const parsed = parseOwnedUrl(pv.detailsUrl, tenant.origin);

    if (parsed !== null) {
      const segs = parsed.pathname.split("/").filter(Boolean);

      if (segs.length === 5 && segs[0] === tenant.pathStyle) {
        return { url: parsed.href, directDetailUrl: true };
      }
    }
  }

  if (pv.stockNumber !== null && pv.stockNumber.trim().length > 0) {
    const targetModelKey = sliceModelIdentityKey(makeLabel, modelLabel);
    const primaryKey = sliceModelIdentityKey(pv.make, pv.model);

    const sourceKey =
      pv.sourceMake !== null && pv.sourceMake !== undefined && pv.sourceMake.trim().length > 0
        ? sliceModelIdentityKey(pv.sourceMake, pv.model)
        : null;

    const exactModelMatch =
      targetModelKey !== null && (primaryKey === targetModelKey || sourceKey === targetModelKey);

    if (exactModelMatch) {
      return {
        url: `${tenant.origin}${donorPrefix}/${encodeURIComponent(pv.stockNumber.trim())}/${pv.year}`,
        directDetailUrl: false,
      };
    }
  }

  return null;
}

function checkPriorMakeCoverage(
  tenant: UrgiisTenantConfig,
  makes: readonly StoredControl[],
  priorRun: PriorRunSnapshot | undefined,
): YardGuardFailure[] | null {
  if (priorRun === undefined) return null;

  const priorVehicles = getPriorForTenant(tenant, priorRun);

  const priorCount = Math.max(
    tenant.yards.reduce((sum, y) => sum + (priorRun.priorCountsByYard.get(y.code) ?? 0), 0),
    priorVehicles.length,
  );

  const badgeTotal = makes.reduce((sum, m) => sum + m.count, 0);

  if (
    priorCount >= 20 &&
    badgeTotal > 0 &&
    badgeTotal < Math.ceil(priorCount * PRIOR_INVENTORY_COVERAGE_FLOOR)
  ) {
    return [
      ...holdTenantFailures(
        tenant,
        "below-minimum-floor",
        `make directory advertised ${badgeTotal} badges against ${priorCount} prior live vehicles, below 80% floor.`,
      ),
    ];
  }

  if (priorVehicles.length >= 20) {
    const discoveredMakes = new Set<string>();
    const discoveredSlugs = new Set<string>();

    for (const m of makes) {
      discoveredMakes.add(normalizeCanonicalMake(m.label).toUpperCase());

      for (const part of m.label.split("/")) {
        const trimmed = part.trim();

        if (trimmed.length > 0) {
          discoveredMakes.add(normalizeCanonicalMake(trimmed).toUpperCase());
        }
      }

      const seg = m.path.split("/").filter(Boolean)[1];

      if (seg !== undefined && seg.length > 0) {
        discoveredSlugs.add(seg.toUpperCase());
        discoveredMakes.add(normalizeCanonicalMake(decodeUrgRouteLabel(seg)).toUpperCase());
      }
    }

    const isVehicleMakeDiscovered = (pv: CensusVehicle): boolean => {
      const canonical = normalizeCanonicalMake(pv.make).toUpperCase();

      if (discoveredMakes.has(canonical)) return true;

      const sourceCanonical =
        pv.sourceMake !== null && pv.sourceMake !== undefined && pv.sourceMake.trim().length > 0
          ? normalizeCanonicalMake(pv.sourceMake).toUpperCase()
          : null;

      if (sourceCanonical !== null && discoveredMakes.has(sourceCanonical)) return true;

      if (pv.detailsUrl !== null) {
        const parsed = URL.parse(pv.detailsUrl);
        const segs = parsed?.pathname.split("/").filter(Boolean) ?? [];

        if (segs.length === 5 && segs[0] === tenant.pathStyle && segs[1] !== undefined) {
          if (discoveredSlugs.has(segs[1].toUpperCase())) return true;
        }
      }

      return false;
    };

    const priorMakeSet = new Set<string>();
    const matchedPriorMakes = new Set<string>();
    let covered = 0;

    for (const pv of priorVehicles) {
      const canonical = normalizeCanonicalMake(pv.make).toUpperCase();
      priorMakeSet.add(canonical);

      if (isVehicleMakeDiscovered(pv)) {
        covered += 1;
        matchedPriorMakes.add(canonical);
      }
    }

    if (covered < Math.ceil(priorVehicles.length * PRIOR_MAKE_VEHICLE_COVERAGE_FLOOR)) {
      return [
        ...holdTenantFailures(
          tenant,
          "below-minimum-floor",
          `make directory covered ${covered}/${priorVehicles.length} prior live vehicles (<85%).`,
        ),
      ];
    }

    if (
      priorMakeSet.size >= 4 &&
      matchedPriorMakes.size < Math.ceil(priorMakeSet.size * PRIOR_MAKE_COUNT_COVERAGE_FLOOR)
    ) {
      return [
        ...holdTenantFailures(
          tenant,
          "below-minimum-floor",
          `make directory matched ${matchedPriorMakes.size}/${priorMakeSet.size} prior makes (<80%).`,
        ),
      ];
    }

    for (const y of tenant.yards) {
      const yardPrior = priorRun.priorVehiclesByYard?.get(y.code) ?? [];

      if (yardPrior.length === 0) continue;

      const missingByMake = new Map<string, number>();
      let droppedTotal = 0;

      for (const pv of yardPrior) {
        if (isVehicleMakeDiscovered(pv)) continue;
        const canonical = normalizeCanonicalMake(pv.make).toUpperCase();
        missingByMake.set(canonical, (missingByMake.get(canonical) ?? 0) + 1);
        droppedTotal += 1;
      }

      const wellStockedDropped = [...missingByMake.entries()]
        .filter(([, count]) => count >= PRIOR_DISAPPEARED_MAKE_MIN_CARS)
        .sort((a, b) => b[1] - a[1]);

      if (
        wellStockedDropped.length > 0 ||
        droppedTotal >= PRIOR_DISAPPEARED_MAKES_TOTAL_FLOOR ||
        (yardPrior.length >= 20 &&
          droppedTotal > Math.floor(yardPrior.length * PRIOR_DISAPPEARED_MAKES_SHARE_FLOOR))
      ) {
        const top = [...missingByMake.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 4)
          .map(([mk, cnt]) => `${mk}(${cnt})`)
          .join(", ");

        return [
          ...holdTenantFailures(
            tenant,
            "below-minimum-floor",
            `yard ${y.code} makes menu dropped ${droppedTotal}/${yardPrior.length} prior cars across disappeared makes: ${top}.`,
          ),
        ];
      }
    }
  }

  return null;
}

function checkTenantFinalization(
  tenant: UrgiisTenantConfig,
  st: TenantCrawlState,
): readonly YardGuardFailure[] | null {
  if (st.modelBadgeTotal > 0 && st.brokenRouteBadges * 100 > st.modelBadgeTotal) {
    return holdTenantFailures(
      tenant,
      "claimed-total-mismatch",
      `${st.brokenRouteBadges}/${st.modelBadgeTotal} advertised donors are platform-unreachable (>1%).`,
    );
  }

  if (
    st.modelBadgeTotal === 0
      ? st.unreadableBadges > 0
      : st.unreadableBadges * 100 > st.modelBadgeTotal * UNREADABLE_MODEL_LIMIT_PERCENT
  ) {
    return holdTenantFailures(
      tenant,
      "claimed-total-mismatch",
      `${st.unreadableBadges}/${st.modelBadgeTotal} advertised donors are in unreadable models (>30%).`,
    );
  }

  const readableBadges = Math.max(
    0,
    st.modelBadgeTotal - st.unreadableBadges - st.brokenRouteBadges,
  );

  if (
    readableBadges > 0 &&
    st.coveredBadgeTotal < Math.ceil(readableBadges * READABLE_BADGE_COVERAGE_FLOOR)
  ) {
    return holdTenantFailures(
      tenant,
      "claimed-total-mismatch",
      `covered ${st.coveredBadgeTotal}/${readableBadges} readable badge cards (<90%).`,
    );
  }

  let totalAccepted = 0;

  for (const y of tenant.yards) {
    const accepted = st.acceptedByYard[y.code] ?? 0;
    totalAccepted += accepted;

    const effectiveYardFloor =
      st.unreadableBadges > 0
        ? Math.max(1, Math.floor(y.initialMinimumCount * 0.7))
        : y.initialMinimumCount;

    if (accepted + st.unreadableBadges < y.initialMinimumCount || accepted < effectiveYardFloor) {
      return holdTenantFailures(
        tenant,
        "below-minimum-floor",
        `yard ${y.code} accepted ${accepted} donors (unreadable=${st.unreadableBadges}) below floor ${y.initialMinimumCount}.`,
      );
    }
  }

  const effectiveTenantFloor =
    st.unreadableBadges > 0
      ? Math.max(1, Math.floor(tenant.minimumInventory * 0.7))
      : tenant.minimumInventory;

  if (
    totalAccepted + st.unreadableBadges < tenant.minimumInventory ||
    totalAccepted < effectiveTenantFloor
  ) {
    return holdTenantFailures(
      tenant,
      "below-minimum-floor",
      `tenant accepted ${totalAccepted} donors (unreadable=${st.unreadableBadges}) below floor ${tenant.minimumInventory}.`,
    );
  }

  return null;
}

interface ParsedPageKey {
  readonly kind: "owner" | "makes" | "arrivals" | "menu" | "model" | "retry" | "detail" | "recheck";
  readonly tenantCode: string;
  readonly rest: string;
}

function parsePageKey(key: string): ParsedPageKey {
  const first = key.indexOf(":");
  const second = first >= 0 ? key.indexOf(":", first + 1) : -1;
  const kindRaw = first >= 0 ? key.slice(0, first) : key;

  const tenantCode =
    first >= 0 ? (second >= 0 ? key.slice(first + 1, second) : key.slice(first + 1)) : "";

  const rest = second >= 0 ? key.slice(second + 1) : "";

  if (
    kindRaw === "owner" ||
    kindRaw === "makes" ||
    kindRaw === "arrivals" ||
    kindRaw === "menu" ||
    kindRaw === "model" ||
    kindRaw === "retry" ||
    kindRaw === "detail" ||
    kindRaw === "recheck"
  ) {
    return { kind: kindRaw, tenantCode, rest };
  }

  throw new Error(`Unrecognized URG IIS page key "${key}".`);
}

function isTenantWorkFinished(st: TenantCrawlState): boolean {
  return (
    st.pendingMenus === 0 &&
    st.pendingModels === 0 &&
    st.pendingRetries === 0 &&
    st.retryModels.length === 0 &&
    st.unreadableModels.length === 0 &&
    st.pendingDetails === 0 &&
    st.pendingRechecks === 0
  );
}

function buildFinalUnreadableSlices(st: TenantCrawlState): readonly UnreadableSlice[] | undefined {
  const slices: UnreadableSlice[] = [];

  for (const entry of st.unreadableSlicesPending) {
    if (!entry.priorVehiclesIncomplete && entry.unresolvedCount === 0) continue;

    slices.push({
      yardCode: entry.yardCode,
      sliceKey: entry.sliceKey,
      make: entry.make,
      model: entry.model,
      reason: entry.reason,
      advertisedCount: entry.priorVehiclesIncomplete
        ? Math.max(1, entry.badgeCount)
        : entry.unresolvedCount,
      excludeVins: entry.confirmedDepartedVins.length > 0 ? entry.confirmedDepartedVins : undefined,
    });
  }

  return slices.length > 0 ? slices : undefined;
}

function updatePendingUnreadableSlices(
  list: readonly StoredUnreadableSlice[],
  yardCode: string,
  sliceKeys: readonly string[],
  updater: (entry: StoredUnreadableSlice) => StoredUnreadableSlice,
): readonly StoredUnreadableSlice[] {
  const targetSet = new Set(sliceKeys);

  return list.map((entry) =>
    entry.yardCode === yardCode && targetSet.has(entry.sliceKey) ? updater(entry) : entry,
  );
}

function resolvePriorYardForSeller(
  tenant: UrgiisTenantConfig,
  vin: string,
  detailUrl: string,
  indexedPrior: IndexedPriorTenant,
): string | null {
  if (tenant.sellerYards === undefined) return tenantPrimaryYardCode(tenant);

  return indexedPrior.yardByVinDetail.get(`${vin}::${detailUrl}`) ?? null;
}

function resolveRejectedYardCode(
  tenant: UrgiisTenantConfig,
  vin: string | null,
  stock: string | null,
  indexedPrior: IndexedPriorTenant,
): string {
  if (tenant.sellerYards !== undefined) {
    const byVin = vin !== null ? indexedPrior.yardByVin.get(vin) : undefined;

    if (byVin !== undefined) return byVin;
    const byStock = stock !== null ? indexedPrior.yardByStock.get(stock) : undefined;

    if (byStock !== undefined) return byStock;
  }

  return tenantPrimaryYardCode(tenant);
}

export function createUrgiisSource(options?: {
  readonly tenants?: readonly UrgiisTenantConfig[] | undefined;
  readonly sweepDays?: number | undefined;
}): SourceDefinition<UrgiisRow, UrgiisState> {
  const tenants = options?.tenants ?? URGIIS_TENANTS;
  const sweepDays = options?.sweepDays ?? DEFAULT_SWEEP_DAYS;
  const tenantMap = new Map(tenants.map((t) => [t.code, t] as const));
  const allYards = buildUrgiisYards(tenants);

  const sharedDetailsUrls = tenants.flatMap((t) =>
    t.arrivalsPath !== null ? [`${t.origin}${t.arrivalsPath}`] : [],
  );

  return {
    source: "urgiis",
    realVinConflictPolicy: "quarantine-on-identity-mismatch",
    sharedDetailsUrls,
    yards: { kind: "static", yards: allYards },
    site: {
      baseUrl: "https://eagleautopart.com",
      platform: "urgiis-multi-tenant",
      sharedOriginGroup: "urg:66.42.115.19",
      transport: "http",
      // Cloudflare-fronted URG IIS origins (norbsauto.com, chucksautosalvageinc.com)
      // return cf-cache-status: REVALIDATED (Age omitted) on origin-validated empty model pages.
      allowRevalidatedEmpty: true,
      limits: {
        requestTimeoutMs: documentedOverride(
          120_000,
          "Boat/Kernel browser tenants require up to 120s per page under Cloudflare clearance.",
        ),
        spacingMs: documentedOverride(
          3_500,
          "Match Lambert 3.5s pacing on shared Vultr/Cloudways server 66.42.115.19.",
        ),
        maxAttemptsPerPage: documentedOverride(
          7,
          "Cover transient 403/5xx deferrals across 18 independent URG IIS origins.",
        ),
        censusLifetimeMs: documentedOverride(
          72 * 60 * 60 * 1_000,
          "Allow up to 72h for cold multi-tenant URG IIS census recovery across 18 origins.",
        ),
        notReadMaxRatio: documentedOverride(
          0.3,
          "Enforce the 30% unreadable-model retention ceiling (norbs #1264) per yard.",
        ),
      },
    },

    start() {
      const pages = tenants.map((tenant) =>
        buildTenantRequest(tenant, {
          key: `owner:${tenant.code}`,
          kind: "owner-guard",
          url: `${tenant.origin}${tenant.ownerPath}`,
        }),
      );

      const initialTenants: Record<string, TenantCrawlState> = {};

      for (const t of tenants) initialTenants[t.code] = emptyTenantState();

      return {
        pages,
        initialState: { tenants: initialTenants },
      };
    },

    read(page, body, ctx): ReadOutcome<UrgiisRow, UrgiisState> {
      const parsedKey = parsePageKey(page.key);
      const tenant = tenantMap.get(parsedKey.tenantCode);

      if (tenant === undefined) {
        throw new Error(`Unknown URG IIS tenant "${parsedKey.tenantCode}".`);
      }

      const st = ctx.state.tenants[tenant.code] ?? emptyTenantState();
      const indexedPrior = getIndexedPriorForTenant(tenant, ctx.priorRun);
      const priorForTenant = indexedPrior.vehicles;

      const setTenantState = (nextTenant: TenantCrawlState): UrgiisState => ({
        tenants: { ...ctx.state.tenants, [tenant.code]: nextTenant },
      });

      const failTenant = (
        reason: YardGuardFailure["reason"],
        detail: string,
        nextTenant: TenantCrawlState = clearTenantHeavyState(st),
      ): ReadOutcome<UrgiisRow, UrgiisState> => ({
        yardGuardFailures: holdTenantFailures(tenant, reason, detail),
        state: setTenantState(nextTenant),
      });

      interface FlushResult {
        readonly next: readonly PageRequest[];
        readonly state: TenantCrawlState;
        readonly guardFailures?: readonly YardGuardFailure[] | undefined;
        readonly unreadableSlices?: readonly UnreadableSlice[] | undefined;
      }

      const flushPendingArrivalsAndFinalize = (
        cur: TenantCrawlState,
        cars: RawRowObservation<UrgiisRow>[],
        rejected: RejectedRowObservation[],
      ): FlushResult => {
        if (cur.pendingMenus > 0 || cur.pendingModels > 0) {
          return { next: [], state: cur };
        }

        if (cur.retryModels.length > 0 && cur.pendingRetries === 0) {
          const retryPages: PageRequest[] = [];

          for (const modelPath of cur.retryModels) {
            const meta = cur.modelIndex[modelPath];

            if (meta === undefined) continue;

            const donorPrefix = urgiisTenantModelRoute(meta.modelPath, tenant).donorPath.replace(
              /\/$/u,
              "",
            );

            retryPages.push(
              buildTenantRequest(tenant, {
                key: `retry:${tenant.code}:${meta.modelPath}`,
                kind: "listing",
                url: urgiisTenantWireUrl(meta.modelPath, tenant),
                slice: {
                  key: `${tenant.origin}${donorPrefix}/`,
                  make: meta.makeLabel,
                  model: meta.modelLabel,
                },
              }),
            );
          }

          return {
            next: retryPages,
            state: {
              ...cur,
              pendingRetries: retryPages.length,
              retryModels: [],
            },
          };
        }

        if (cur.pendingRetries > 0) {
          return { next: [], state: cur };
        }

        const nextDetails: PageRequest[] = [];
        const nextPendingDetailCards = { ...cur.pendingDetailCards };
        const acceptedByYard = { ...cur.acceptedByYard };
        const consumedSet = new Set(cur.consumedArrivals);
        const remainingArrivals: { readonly idx: number; readonly card: StoredArrivalCard }[] = [];

        for (let i = 0; i < cur.arrivals.length; i += 1) {
          const card = cur.arrivals[i];

          if (card !== undefined && !consumedSet.has(i)) {
            remainingArrivals.push({ idx: i, card });
          }
        }

        if (remainingArrivals.length > 0) {
          const pubIdx = buildPublishedModelsIndex(cur.publishedModels);

          const assessedArrivals = remainingArrivals.map(({ card }) =>
            assessUrgiisCard(card, { kind: "arrivals" }, tenant, pubIdx),
          );

          if (assessedArrivals.some((a) => a.foreignSpill)) {
            return {
              next: [],
              state: clearTenantHeavyState(cur),
              guardFailures: holdTenantFailures(
                tenant,
                "owner-or-config-changed",
                "arrivals page contained foreign CloudFront supplier image spill.",
              ),
            };
          }

          const arrVinSigs = new Map<string, Set<string>>();
          const arrDestVins = new Map<string, Set<string>>();

          for (const a of assessedArrivals) {
            if (a.kind === "excluded") continue;

            for (const v of a.validVinClaims) {
              const s = arrVinSigs.get(v) ?? new Set<string>();
              s.add(a.identitySignature);
              arrVinSigs.set(v, s);
            }

            if (a.destination !== null) {
              const s = arrDestVins.get(a.destination) ?? new Set<string>();

              for (const v of a.validVinClaims) s.add(v);
              arrDestVins.set(a.destination, s);
            }
          }

          const arrConflicts = new Set<string>();

          for (const [v, s] of arrVinSigs) if (s.size > 1) arrConflicts.add(v);

          for (const vs of arrDestVins.values())
            if (vs.size > 1) for (const v of vs) arrConflicts.add(v);

          for (const a of assessedArrivals) {
            if (a.kind === "excluded") continue;
            const conflicted = a.validVinClaims.some((v) => arrConflicts.has(v));

            if (
              conflicted ||
              a.reasons.length > 0 ||
              a.vin === null ||
              a.year === null ||
              a.destination === null
            ) {
              const vinForReject = a.vin ?? a.validVinClaims[0] ?? null;
              const extraVins = a.validVinClaims.filter((v) => v !== vinForReject);

              rejected.push({
                yardCode: resolveRejectedYardCode(
                  tenant,
                  vinForReject,
                  a.record.stock,
                  indexedPrior,
                ),
                vin: vinForReject,
                reason: conflicted ? "same-page-identity-conflict" : a.reasons.join(","),
                context: {
                  stockNumber: a.record.stock,
                  partialVin: a.record.vins[0] ?? null,
                  year: a.year,
                  detailsUrl: a.destination,
                  extraVins: extraVins.length > 0 ? extraVins : undefined,
                },
              });
              continue;
            }

            const emittedDetailsUrl =
              tenant.arrivalsPath !== null
                ? `${tenant.origin}${tenant.arrivalsPath}`
                : a.destination;

            if (tenant.sellerYards !== undefined) {
              const priorYard = resolvePriorYardForSeller(
                tenant,
                a.vin,
                a.destination,
                indexedPrior,
              );

              if (priorYard !== null) {
                acceptedByYard[priorYard] = (acceptedByYard[priorYard] ?? 0) + 1;
                cars.push({
                  yardCode: priorYard,
                  identityKey: a.vin,
                  row: {
                    vin: a.vin,
                    year: a.year,
                    make: a.make,
                    model: a.model,
                    stockNumber: a.record.stock,
                    imageUrl: a.imageUrl,
                    availableDate: a.availableDate,
                    detailsUrl: emittedDetailsUrl,
                  },
                });
              } else if (
                a.record.stock !== null &&
                nextPendingDetailCards[a.destination] === undefined
              ) {
                nextPendingDetailCards[a.destination] = {
                  vin: a.vin,
                  year: a.year,
                  make: a.make,
                  model: a.model,
                  stockNumber: a.record.stock,
                  imageUrl: a.imageUrl,
                  availableDate: a.availableDate,
                  detailUrl: a.destination,
                  emittedDetailsUrl,
                };
                nextDetails.push(
                  buildTenantRequest(tenant, {
                    key: `detail:${tenant.code}:${a.destination}`,
                    kind: "detail",
                    url: a.destination,
                    allowedStatuses: [404, 410],
                  }),
                );
              } else {
                rejected.push({
                  yardCode: resolveRejectedYardCode(tenant, a.vin, a.record.stock, indexedPrior),
                  vin: a.vin,
                  reason: "missing-seller-detail-url",
                  context: { stockNumber: a.record.stock, year: a.year, detailsUrl: a.destination },
                });
              }
            } else {
              const yardCode = tenantPrimaryYardCode(tenant);
              acceptedByYard[yardCode] = (acceptedByYard[yardCode] ?? 0) + 1;
              cars.push({
                yardCode,
                identityKey: a.vin,
                row: {
                  vin: a.vin,
                  year: a.year,
                  make: a.make,
                  model: a.model,
                  stockNumber: a.record.stock,
                  imageUrl: a.imageUrl,
                  availableDate: a.availableDate,
                  detailsUrl: emittedDetailsUrl,
                },
              });
            }
          }
        }

        // Capture active arrivals VINs before clearing cur.arrivals so recheck planning
        // skips cars already emitted fresh from today's live arrivals feed.
        const activeArrivalVins = new Set<string>();

        for (const arrCard of cur.arrivals) {
          for (const rawVin of arrCard.vins) {
            const canonical = inventoryVinWithCheckDigit(rawVin, arrCard.years[0] ?? "");

            if (canonical !== null) activeArrivalVins.add(canonical);
          }
        }

        let nextRecheckRequests: PageRequest[] = [];
        let nextPendingRecheckCards = cur.pendingRecheckCards;
        let nextUnreadableSlices = cur.unreadableSlicesPending;
        let nextRechecksPlanned = cur.rechecksPlanned;

        if (!cur.rechecksPlanned && cur.unreadableModels.length > 0) {
          const planned = planTenantRechecks(tenant, cur, ctx.priorRun, activeArrivalVins);

          nextRecheckRequests = [...planned.requests];
          nextPendingRecheckCards = planned.pendingRecheckCards;
          nextUnreadableSlices = planned.slices;
          nextRechecksPlanned = true;
        }

        const updated: TenantCrawlState = {
          ...cur,
          arrivals: [],
          consumedArrivals: [],
          unreadableModels: [],
          rechecksPlanned: nextRechecksPlanned,
          pendingDetails: cur.pendingDetails + nextDetails.length,
          pendingRechecks: cur.pendingRechecks + nextRecheckRequests.length,
          pendingDetailCards: nextPendingDetailCards,
          pendingRecheckCards: nextPendingRecheckCards,
          unreadableSlicesPending: nextUnreadableSlices,
          acceptedByYard,
        };

        const queuedNext = [...nextDetails, ...nextRecheckRequests];

        if (updated.pendingDetails > 0 || updated.pendingRechecks > 0) {
          return { next: queuedNext, state: updated };
        }

        const finalGuard = checkTenantFinalization(tenant, updated);
        const finalUnreadable = buildFinalUnreadableSlices(updated);

        return {
          next: [],
          state: clearTenantHeavyState(updated),
          guardFailures: finalGuard ?? undefined,
          unreadableSlices: finalUnreadable,
        };
      };

      interface IndexedArrivalEntry {
        readonly idx: number;
        readonly assessed: AssessedUrgiisCard;
        readonly ownsLink: boolean;
      }

      const buildArrivalsIndex = (
        arrivals: readonly StoredArrivalCard[],
        publishedIndex: PublishedModelsIndex,
      ): ReadonlyMap<string, readonly IndexedArrivalEntry[]> => {
        if (arrivals.length === 0) return new Map();

        const assessedList = arrivals.map((card) =>
          assessUrgiisCard(card, { kind: "arrivals" }, tenant, publishedIndex),
        );

        const destVinsMap = new Map<string, Set<string>>();

        for (let i = 0; i < arrivals.length; i += 1) {
          const card = arrivals[i];
          const assessed = assessedList[i];

          if (card === undefined || assessed === undefined) continue;

          for (const d of card.destinations) {
            const set = destVinsMap.get(d) ?? new Set<string>();

            for (const v of assessed.validVinClaims) set.add(v);
            destVinsMap.set(d, set);
          }
        }

        const byVin = new Map<string, IndexedArrivalEntry[]>();

        for (let i = 0; i < arrivals.length; i += 1) {
          const card = arrivals[i];
          const assessed = assessedList[i];

          if (
            card === undefined ||
            assessed === undefined ||
            assessed.kind !== "evaluated" ||
            assessed.reasons.length > 0 ||
            assessed.vin === null ||
            assessed.year === null ||
            assessed.destination === null
          ) {
            continue;
          }

          const vin = assessed.vin;

          const ownsLink = card.destinations.every((d) => {
            const claimants = destVinsMap.get(d);

            return claimants !== undefined && claimants.size === 1 && claimants.has(vin);
          });

          const list = byVin.get(vin);
          const entry: IndexedArrivalEntry = { idx: i, assessed, ownsLink };

          if (list === undefined) byVin.set(vin, [entry]);
          else list.push(entry);
        }

        return byVin;
      };

      interface MergedArrivalMetadata {
        readonly imageUrl: string | null;
        readonly availableDate: string | null;
        readonly stockNumber: string | null;
        readonly consumedIndices: readonly number[];
      }

      const mergeMatchingArrivals = (
        arrivalsByVin: ReadonlyMap<string, readonly IndexedArrivalEntry[]>,
        consumedSet: ReadonlySet<number>,
        vin: string,
        year: number,
        stock: string | null,
        leaf: string,
        destination: string,
        imageUrl: string | null,
        availableDate: string | null,
      ): MergedArrivalMetadata => {
        const candidates = arrivalsByVin.get(vin);

        if (candidates === undefined || candidates.length === 0) {
          return {
            stockNumber: stock,
            imageUrl,
            availableDate,
            consumedIndices: [],
          };
        }

        const matchedIndices: number[] = [];
        const stocks = new Set<string>(stock !== null ? [stock] : []);
        const images = new Set<string>(imageUrl !== null ? [imageUrl] : []);
        const dates = new Set<string>(availableDate !== null ? [availableDate] : []);

        for (const { idx, assessed, ownsLink } of candidates) {
          if (consumedSet.has(idx) || assessed.year !== year || assessed.destination === null) {
            continue;
          }

          const exactMatch = assessed.destination === destination;

          const adoptedMatch =
            !exactMatch &&
            ownsLink &&
            stock !== null &&
            assessed.record.stock === stock &&
            assessed.leaf === leaf &&
            sameCarOtherMakeDestination(assessed.destination, destination);

          if (!exactMatch && !adoptedMatch) continue;

          matchedIndices.push(idx);

          if (assessed.record.stock !== null) stocks.add(assessed.record.stock);

          if (assessed.imageUrl !== null) images.add(assessed.imageUrl);

          if (assessed.availableDate !== null) dates.add(assessed.availableDate);
        }

        return {
          stockNumber: stocks.size === 1 ? ([...stocks][0] ?? null) : null,
          imageUrl: images.size === 1 ? ([...images][0] ?? null) : null,
          availableDate: dates.size === 1 ? ([...dates][0] ?? null) : null,
          consumedIndices: matchedIndices,
        };
      };

      if (parsedKey.kind === "recheck") {
        const recheckId = parsedKey.rest;
        const pending = st.pendingRecheckCards[recheckId];

        if (pending === undefined) {
          return {
            empty: { kind: "confirmed-empty" },
            state: setTenantState(st),
          };
        }

        const { [recheckId]: _done, ...restRechecks } = st.pendingRecheckCards;
        const remainingRechecks = Math.max(0, st.pendingRechecks - 1);
        const cars: RawRowObservation<UrgiisRow>[] = [];
        const acceptedByYard = { ...st.acceptedByYard };
        let coveredBadgeTotal = st.coveredBadgeTotal;
        let nextSlices = st.unreadableSlicesPending;
        let nextRecheckFailureStreak = 0;

        const markGone = () => {
          nextSlices = updatePendingUnreadableSlices(
            nextSlices,
            pending.yardCode,
            pending.sliceKeys,
            (entry) => ({
              ...entry,
              confirmedDepartedVins: entry.confirmedDepartedVins.includes(pending.vin)
                ? entry.confirmedDepartedVins
                : [...entry.confirmedDepartedVins, pending.vin],
            }),
          );
        };

        const markUnresolved = () => {
          nextSlices = updatePendingUnreadableSlices(
            nextSlices,
            pending.yardCode,
            pending.sliceKeys,
            (entry) => ({
              ...entry,
              unresolvedCount: entry.unresolvedCount + 1,
            }),
          );
        };

        if (body.status === 404 || body.status === 410) {
          if (pending.directDetailUrl) markGone();
          else markUnresolved();
        } else {
          const docCheck = verifyCompleteHtml(body.body, {
            origin: tenant.origin,
            requestUrl: page.url,
            expectedUrgId: tenant.urgid,
          });

          if (!docCheck.ok) {
            if (docCheck.isOwnerFailure && hasAnyUrgIdDeclaration(body.body)) {
              return failTenant("owner-or-config-changed", `${page.key}: ${docCheck.reason}`);
            }

            nextRecheckFailureStreak = st.recheckFailureStreak + 1;
            markUnresolved();
          } else {
            const presence = parseUrgiisDetailPresence(docCheck.html, {
              stock: pending.stockNumber,
              year: String(pending.year),
              vin: pending.vin,
            });

            if (presence === "gone") {
              if (pending.directDetailUrl) markGone();
              else markUnresolved();
            } else if (presence === "listed") {
              let targetYard: string | null = pending.yardCode;

              if (tenant.sellerYards !== undefined) {
                try {
                  targetYard = parseUrgiisDetailSeller(docCheck.html, tenant, {
                    stock: pending.stockNumber,
                    year: String(pending.year),
                    vin: pending.vin,
                  });
                } catch (cause) {
                  return failTenant(
                    "owner-or-config-changed",
                    `${page.key}: ${cause instanceof Error ? cause.message : String(cause)}`,
                  );
                }
              }

              if (targetYard !== null) {
                acceptedByYard[targetYard] = (acceptedByYard[targetYard] ?? 0) + 1;
                coveredBadgeTotal += 1;
                cars.push({
                  yardCode: targetYard,
                  identityKey: pending.vin,
                  row: {
                    vin: pending.vin,
                    year: pending.year,
                    make: pending.make,
                    model: pending.model,
                    stockNumber: pending.stockNumber,
                    imageUrl: pending.imageUrl,
                    availableDate: pending.availableDate,
                    detailsUrl: pending.detailUrl,
                  },
                });
              } else {
                markUnresolved();
              }
            } else {
              markUnresolved();
            }
          }
        }

        const breakerTripped = nextRecheckFailureStreak >= RECHECK_FAILURE_BREAKER_THRESHOLD;
        let finalPendingRechecks = remainingRechecks;
        let finalPendingRecheckCards = restRechecks;

        if (breakerTripped) {
          for (const rem of Object.values(restRechecks)) {
            nextSlices = updatePendingUnreadableSlices(
              nextSlices,
              rem.yardCode,
              rem.sliceKeys,
              (entry) => ({
                ...entry,
                unresolvedCount: entry.unresolvedCount + 1,
              }),
            );
          }

          finalPendingRechecks = 0;
          finalPendingRecheckCards = {};
        }

        const updated: TenantCrawlState = {
          ...st,
          pendingRechecks: finalPendingRechecks,
          recheckFailureStreak: nextRecheckFailureStreak,
          recheckBreakerTripped: st.recheckBreakerTripped || breakerTripped,
          coveredBadgeTotal,
          pendingRecheckCards: finalPendingRecheckCards,
          unreadableSlicesPending: nextSlices,
          acceptedByYard,
        };

        const tenantFinished = isTenantWorkFinished(updated);
        const noPrimaryYardCars = cars.every((c) => c.yardCode !== tenantPrimaryYardCode(tenant));
        const cancelKeyPrefixes = breakerTripped ? [`recheck:${tenant.code}:`] : undefined;

        if (tenantFinished) {
          const finalGuard = checkTenantFinalization(tenant, updated);
          const finalUnreadable = buildFinalUnreadableSlices(updated);

          return {
            cars,
            cancelKeyPrefixes,
            empty:
              noPrimaryYardCars && finalUnreadable === undefined
                ? { kind: "confirmed-empty" }
                : undefined,
            unreadableSlices: finalUnreadable,
            yardGuardFailures: finalGuard ?? undefined,
            state: setTenantState(clearTenantHeavyState(updated)),
          };
        }

        return {
          cars,
          cancelKeyPrefixes,
          empty: noPrimaryYardCars ? { kind: "confirmed-empty" } : undefined,
          state: setTenantState(updated),
        };
      }

      if (parsedKey.kind === "detail") {
        const detailUrl = parsedKey.rest;
        const pending = st.pendingDetailCards[detailUrl];

        if (pending === undefined) {
          return failTenant(
            "owner-or-config-changed",
            `missing pending detail metadata for "${detailUrl}".`,
          );
        }

        const { [detailUrl]: _done, ...restPending } = st.pendingDetailCards;
        const remainingDetails = Math.max(0, st.pendingDetails - 1);
        const cars: RawRowObservation<UrgiisRow>[] = [];
        const rejected: RejectedRowObservation[] = [];
        const acceptedByYard = { ...st.acceptedByYard };

        if (body.status === 404 || body.status === 410) {
          rejected.push({
            yardCode: resolveRejectedYardCode(
              tenant,
              pending.vin,
              pending.stockNumber,
              indexedPrior,
            ),
            vin: pending.vin,
            reason: `detail-http-${body.status}`,
            context: {
              stockNumber: pending.stockNumber,
              year: pending.year,
              detailsUrl: pending.detailUrl,
            },
          });
        } else {
          const docCheck = verifyCompleteHtml(body.body, {
            origin: tenant.origin,
            requestUrl: page.url,
            expectedUrgId: tenant.urgid,
          });

          if (!docCheck.ok) {
            if (docCheck.isOwnerFailure && hasAnyUrgIdDeclaration(body.body)) {
              return failTenant("owner-or-config-changed", `${page.key}: ${docCheck.reason}`);
            }

            rejected.push({
              yardCode: resolveRejectedYardCode(
                tenant,
                pending.vin,
                pending.stockNumber,
                indexedPrior,
              ),
              vin: pending.vin,
              reason: `detail-unreadable:${docCheck.reason}`,
              context: {
                stockNumber: pending.stockNumber,
                year: pending.year,
                detailsUrl: pending.detailUrl,
              },
            });
          } else {
            let sellerYard: string | null;

            try {
              sellerYard = parseUrgiisDetailSeller(docCheck.html, tenant, {
                stock: pending.stockNumber,
                year: String(pending.year),
                vin: pending.vin,
              });
            } catch (cause) {
              return failTenant(
                "owner-or-config-changed",
                `${page.key}: ${cause instanceof Error ? cause.message : String(cause)}`,
              );
            }

            if (sellerYard === null) {
              rejected.push({
                yardCode: resolveRejectedYardCode(
                  tenant,
                  pending.vin,
                  pending.stockNumber,
                  indexedPrior,
                ),
                vin: pending.vin,
                reason: "unattributed-seller-detail",
                context: {
                  stockNumber: pending.stockNumber,
                  year: pending.year,
                  detailsUrl: pending.detailUrl,
                },
              });
            } else {
              acceptedByYard[sellerYard] = (acceptedByYard[sellerYard] ?? 0) + 1;
              cars.push({
                yardCode: sellerYard,
                identityKey: pending.vin,
                row: {
                  vin: pending.vin,
                  year: pending.year,
                  make: pending.make,
                  model: pending.model,
                  stockNumber: pending.stockNumber,
                  imageUrl: pending.imageUrl,
                  availableDate: pending.availableDate,
                  detailsUrl: pending.emittedDetailsUrl,
                },
              });
            }
          }
        }

        const updated: TenantCrawlState = {
          ...st,
          pendingDetails: remainingDetails,
          pendingDetailCards: restPending,
          acceptedByYard,
        };

        const tenantFinished = isTenantWorkFinished(updated);
        const noPrimaryYardCars = cars.every((c) => c.yardCode !== tenantPrimaryYardCode(tenant));

        if (tenantFinished) {
          const finalGuard = checkTenantFinalization(tenant, updated);
          const finalUnreadable = buildFinalUnreadableSlices(updated);

          if (finalGuard !== null) {
            return {
              cars,
              rejected,
              unreadableSlices: finalUnreadable,
              yardGuardFailures: finalGuard,
              state: setTenantState(clearTenantHeavyState(updated)),
            };
          }

          return {
            cars,
            rejected,
            empty:
              noPrimaryYardCars && finalUnreadable === undefined
                ? { kind: "confirmed-empty" }
                : undefined,
            unreadableSlices: finalUnreadable,
            state: setTenantState(clearTenantHeavyState(updated)),
          };
        }

        return {
          cars,
          rejected,
          empty: noPrimaryYardCars ? { kind: "confirmed-empty" } : undefined,
          state: setTenantState(updated),
        };
      }

      const docCheck = verifyCompleteHtml(body.body, {
        origin: tenant.origin,
        requestUrl: page.url,
        expectedUrgId: tenant.urgid,
      });

      if (!docCheck.ok) {
        if (
          (parsedKey.kind === "model" || parsedKey.kind === "retry") &&
          !hasAnyUrgIdDeclaration(body.body)
        ) {
          const modelMeta = st.modelIndex[parsedKey.rest];

          if (modelMeta !== undefined) {
            return handleUnreadableModel(
              tenant,
              st,
              modelMeta,
              parsedKey.kind === "retry",
              docCheck.reason,
              ctx.priorRun,
              setTenantState,
              flushPendingArrivalsAndFinalize,
            );
          }
        }

        return failTenant("owner-or-config-changed", `${page.key}: ${docCheck.reason}`);
      }

      const html = docCheck.html;

      if (parsedKey.kind === "owner") {
        const text = decodeHtmlText(html).replaceAll("’", "'");

        for (const claim of tenant.ownerClaims) {
          if (!text.includes(claim)) {
            return failTenant(
              "owner-or-config-changed",
              `owner page missing required claim "${claim}".`,
            );
          }
        }

        return {
          next: [
            buildTenantRequest(tenant, {
              key: `makes:${tenant.code}`,
              kind: "directory",
              url: `${tenant.origin}${tenant.makesPath}`,
            }),
          ],
          nextPlacement: "front",
        };
      }

      if (parsedKey.kind === "makes") {
        let makes: readonly StoredControl[];

        try {
          makes = parseUrgiisDirectory(html, tenant);
        } catch (cause) {
          return failTenant(
            "owner-or-config-changed",
            cause instanceof Error ? cause.message : String(cause),
          );
        }

        const priorFailure = checkPriorMakeCoverage(tenant, makes, ctx.priorRun);

        if (priorFailure !== null) {
          return {
            yardGuardFailures: priorFailure,
            state: setTenantState(clearTenantHeavyState(st)),
          };
        }

        const nextPages: PageRequest[] = [];

        if (tenant.arrivalsPath !== null) {
          nextPages.push(
            buildTenantRequest(tenant, {
              key: `arrivals:${tenant.code}`,
              kind: "directory",
              url: `${tenant.origin}${tenant.arrivalsPath}`,
            }),
          );
        }

        for (const mk of makes) {
          nextPages.push(
            buildTenantRequest(tenant, {
              key: `menu:${tenant.code}:${mk.path}`,
              kind: "directory",
              url: `${tenant.origin}${mk.path}`,
            }),
          );
        }

        const nextState: TenantCrawlState = {
          ...emptyTenantState(),
          startedAtDay: Math.floor(body.fetchedAt / DAY_MS),
          makes,
          pendingMenus: makes.length,
          makeBadgeTotal: makes.reduce((sum, m) => sum + m.count, 0),
        };

        return {
          next: nextPages,
          nextPlacement: "front",
          state: setTenantState(nextState),
        };
      }

      if (parsedKey.kind === "arrivals") {
        let parsedArrivals: ReturnType<typeof parseUrgiisCards>;

        try {
          parsedArrivals = parseUrgiisCards(html, tenant, "arrivals");
        } catch (cause) {
          return failTenant(
            "owner-or-config-changed",
            cause instanceof Error ? cause.message : String(cause),
          );
        }

        return {
          empty: { kind: "confirmed-empty" },
          state: setTenantState({
            ...st,
            arrivals: parsedArrivals.records,
          }),
        };
      }

      if (parsedKey.kind === "menu") {
        const makePath = parsedKey.rest;
        const makeEntry = st.makes.find((m) => m.path === makePath);

        if (makeEntry === undefined) {
          return failTenant("owner-or-config-changed", `unknown make directory "${makePath}".`);
        }

        let models: readonly StoredControl[];

        try {
          models = parseUrgiisDirectory(html, tenant, makeEntry);
        } catch (cause) {
          return failTenant(
            "owner-or-config-changed",
            cause instanceof Error ? cause.message : String(cause),
          );
        }

        const nextModelIndex = { ...st.modelIndex };
        const nextPublished = [...st.publishedModels];
        let addedBadges = 0;

        for (const md of models) {
          if (nextModelIndex[md.path] === undefined) addedBadges += md.count;
          const donorPath = urgiisTenantModelRoute(md.path, tenant).donorPath;

          nextModelIndex[md.path] = {
            makePath: makeEntry.path,
            makeLabel: makeEntry.label,
            modelPath: md.path,
            modelLabel: md.label,
            count: md.count,
          };

          nextPublished.push({
            makeLabel: makeEntry.label,
            modelLabel: md.label,
            donorPath,
          });
        }

        const remainingMenus = Math.max(0, st.pendingMenus - 1);
        const totalModelBadges = st.modelBadgeTotal + addedBadges;

        if (remainingMenus > 0) {
          return {
            state: setTenantState({
              ...st,
              pendingMenus: remainingMenus,
              modelBadgeTotal: totalModelBadges,
              publishedModels: nextPublished,
              modelIndex: nextModelIndex,
            }),
          };
        }

        // Last make menu finished: verify model-menu coverage floor and plan carried vs fetched models.
        if (
          st.makeBadgeTotal > 0 &&
          totalModelBadges < Math.ceil(st.makeBadgeTotal * MODEL_MENU_COVERAGE_FLOOR)
        ) {
          return failTenant(
            "claimed-total-mismatch",
            `model menus advertised ${totalModelBadges}/${st.makeBadgeTotal} make-menu badges (<95%).`,
          );
        }

        const priorVinSet = new Set(priorForTenant.map((v) => v.vin));

        const arrivalValidVins = st.arrivals.flatMap((card) =>
          card.vins
            .map((v) => inventoryVinWithCheckDigit(v, card.years[0] ?? ""))
            .filter((v): v is string => v !== null),
        );

        const arrivalsOverflow =
          priorForTenant.length > 0 &&
          arrivalValidVins.length > 0 &&
          arrivalValidVins.every((v) => !priorVinSet.has(v));

        const sweepDay = st.startedAtDay ?? Math.floor(body.fetchedAt / DAY_MS);
        const todayCohort = ((sweepDay % sweepDays) + sweepDays) % sweepDays;
        const allModels = Object.values(nextModelIndex);
        const remainingIndex: Record<string, StoredModelMeta> = {};
        const modelRequests: PageRequest[] = [];
        const carriedCars: RawRowObservation<UrgiisRow>[] = [];
        const rejected: RejectedRowObservation[] = [];
        const acceptedByYard = { ...st.acceptedByYard };
        let coveredBadges = st.coveredBadgeTotal;
        let observedCards = st.observedCardTotal;
        const consumedArrivals = new Set(st.consumedArrivals);

        const pubIdx = buildPublishedModelsIndex(nextPublished);
        const arrivalsByVin = buildArrivalsIndex(st.arrivals, pubIdx);

        for (const meta of allModels) {
          const donorPrefix = urgiisTenantModelRoute(meta.modelPath, tenant).donorPath.replace(
            /\/$/u,
            "",
          );

          const priorForModel = findPriorForDonorPrefix(indexedPrior, donorPrefix);

          const modelPriorVins = new Set(priorForModel.map((v) => v.vin));
          const uniquePriorUrls = new Set(priorForModel.map((v) => v.detailsUrl));

          const hasUnknownArrival = st.arrivals.some((arrCard) => {
            if (
              !arrivalTargetsModel(
                arrCard,
                tenant.origin,
                donorPrefix,
                meta.makeLabel,
                meta.modelLabel,
              )
            ) {
              return false;
            }

            const vins = arrCard.vins
              .map((v) => inventoryVinWithCheckDigit(v, arrCard.years[0] ?? ""))
              .filter((v): v is string => v !== null);

            return vins.length === 0 || vins.some((v) => !modelPriorVins.has(v));
          });

          const modelCohort = fnv1a32(`${tenant.code}:${meta.modelPath}`) % sweepDays;

          const canCarry =
            tenant.arrivalsPath !== null &&
            priorForTenant.length > 0 &&
            !arrivalsOverflow &&
            meta.count > 0 &&
            priorForModel.length === meta.count &&
            uniquePriorUrls.size === priorForModel.length &&
            !hasUnknownArrival &&
            modelCohort !== todayCohort &&
            priorForModel.every((v) => isPriorCarCarrySafe(v, tenant, donorPrefix));

          if (canCarry) {
            const derivedMake = normalizeCanonicalMake(meta.makeLabel);

            const derivedModel = meta.modelLabel.startsWith(`${meta.makeLabel} `)
              ? meta.modelLabel.slice(meta.makeLabel.length).trim()
              : meta.modelLabel;

            for (const pv of priorForModel) {
              const merged = mergeMatchingArrivals(
                arrivalsByVin,
                consumedArrivals,
                pv.vin,
                pv.year,
                pv.stockNumber,
                meta.modelLabel,
                pv.detailsUrl ?? "",
                pv.imageUrl,
                null,
              );

              for (const ci of merged.consumedIndices) consumedArrivals.add(ci);

              acceptedByYard[pv.locationCode] = (acceptedByYard[pv.locationCode] ?? 0) + 1;
              carriedCars.push({
                yardCode: pv.locationCode,
                identityKey: pv.vin,
                row: {
                  vin: pv.vin,
                  year: pv.year,
                  make: derivedMake,
                  model: derivedModel,
                  stockNumber: merged.stockNumber,
                  imageUrl: merged.imageUrl,
                  availableDate: merged.availableDate,
                  detailsUrl: pv.detailsUrl ?? "",
                },
              });
            }

            coveredBadges += meta.count;
            observedCards += priorForModel.length;
          } else {
            remainingIndex[meta.modelPath] = meta;
            modelRequests.push(
              buildTenantRequest(tenant, {
                key: `model:${tenant.code}:${meta.modelPath}`,
                kind: "listing",
                url: urgiisTenantWireUrl(meta.modelPath, tenant),
                slice: {
                  key: `${tenant.origin}${donorPrefix}/`,
                  make: meta.makeLabel,
                  model: meta.modelLabel,
                },
              }),
            );
          }
        }

        const nextTenantState: TenantCrawlState = {
          ...st,
          pendingMenus: 0,
          pendingModels: modelRequests.length,
          modelBadgeTotal: totalModelBadges,
          coveredBadgeTotal: coveredBadges,
          observedCardTotal: observedCards,
          publishedModels: nextPublished,
          modelIndex: remainingIndex,
          consumedArrivals: [...consumedArrivals],
          acceptedByYard,
        };

        if (modelRequests.length === 0) {
          const flushed = flushPendingArrivalsAndFinalize(nextTenantState, carriedCars, rejected);

          return {
            cars: carriedCars,
            rejected,
            unreadableSlices: flushed.unreadableSlices,
            next: flushed.next,
            nextPlacement: "front",
            yardGuardFailures: flushed.guardFailures,
            state: setTenantState(flushed.state),
          };
        }

        return {
          cars: carriedCars,
          next: modelRequests,
          nextPlacement: "front",
          state: setTenantState(nextTenantState),
        };
      }

      // Model or Retry page
      const isRetry = parsedKey.kind === "retry";
      const modelPath = parsedKey.rest;
      const modelMeta = st.modelIndex[modelPath];

      if (modelMeta === undefined) {
        return failTenant("owner-or-config-changed", `missing model metadata for "${modelPath}".`);
      }

      let parsedPage: ReturnType<typeof parseUrgiisCards>;

      try {
        parsedPage = parseUrgiisCards(html, tenant, "model");
      } catch (cause) {
        return failTenant(
          "owner-or-config-changed",
          `${modelPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }

      const donorPath = urgiisTenantModelRoute(modelMeta.modelPath, tenant).donorPath;

      if (parsedPage.nativeEmpty) {
        if (modelMeta.count < EMPTY_MODEL_MINIMUM) {
          const { [modelPath]: _done, ...restModels } = st.modelIndex;

          const nextSt: TenantCrawlState = {
            ...st,
            pendingModels: isRetry ? st.pendingModels : Math.max(0, st.pendingModels - 1),
            pendingRetries: isRetry ? Math.max(0, st.pendingRetries - 1) : st.pendingRetries,
            failureStreak: isRetry ? st.failureStreak : 0,
            modelIndex: restModels,
          };

          const cars: RawRowObservation<UrgiisRow>[] = [];
          const rejected: RejectedRowObservation[] = [];
          const flushed = flushPendingArrivalsAndFinalize(nextSt, cars, rejected);

          return {
            cars,
            rejected,
            empty:
              cars.length === 0 && flushed.unreadableSlices === undefined
                ? { kind: "confirmed-empty" }
                : undefined,
            unreadableSlices: flushed.unreadableSlices,
            next: flushed.next,
            nextPlacement: "front",
            yardGuardFailures: flushed.guardFailures,
            state: setTenantState(flushed.state),
          };
        }

        if (isBrokenUrgiisModelRoute({ path: modelMeta.modelPath, label: modelMeta.modelLabel })) {
          const brokenTotal = st.brokenRouteBadges + modelMeta.count;

          if (st.modelBadgeTotal > 0 && brokenTotal * 100 > st.modelBadgeTotal) {
            return failTenant(
              "claimed-total-mismatch",
              `${brokenTotal}/${st.modelBadgeTotal} advertised donors are platform-unreachable (>1%).`,
            );
          }

          const { [modelPath]: _done, ...restModels } = st.modelIndex;

          const nextSt: TenantCrawlState = {
            ...st,
            pendingModels: isRetry ? st.pendingModels : Math.max(0, st.pendingModels - 1),
            pendingRetries: isRetry ? Math.max(0, st.pendingRetries - 1) : st.pendingRetries,
            brokenRouteBadges: brokenTotal,
            failureStreak: isRetry ? st.failureStreak : 0,
            modelIndex: restModels,
          };

          const cars: RawRowObservation<UrgiisRow>[] = [];
          const rejected: RejectedRowObservation[] = [];
          const flushed = flushPendingArrivalsAndFinalize(nextSt, cars, rejected);

          return {
            cars,
            rejected,
            empty:
              cars.length === 0 && flushed.unreadableSlices === undefined
                ? { kind: "confirmed-empty" }
                : undefined,
            unreadableSlices: flushed.unreadableSlices,
            next: flushed.next,
            nextPlacement: "front",
            yardGuardFailures: flushed.guardFailures,
            state: setTenantState(flushed.state),
          };
        }

        return handleUnreadableModel(
          tenant,
          st,
          modelMeta,
          isRetry,
          `badged model ${modelPath} (count=${modelMeta.count}) returned explicit empty.`,
          ctx.priorRun,
          setTenantState,
          flushPendingArrivalsAndFinalize,
        );
      }

      // Per-model short-page guard: treat severely truncated model pages as unreadable
      // (retry once, then unreadable-slice guard/hold) instead of accepting partial reads.
      const expectedModelCards =
        tenant.modelPageCap !== undefined
          ? Math.min(modelMeta.count, tenant.modelPageCap)
          : modelMeta.count;

      if (
        expectedModelCards > 0 &&
        parsedPage.records.length < expectedModelCards * SHORT_PAGE_MIN_RATIO &&
        expectedModelCards - parsedPage.records.length >= SHORT_PAGE_MIN_DEFICIT
      ) {
        return handleUnreadableModel(
          tenant,
          st,
          modelMeta,
          isRetry,
          `short model page ${modelPath}: rendered ${parsedPage.records.length}/${expectedModelCards} cards (badge=${modelMeta.count}).`,
          ctx.priorRun,
          setTenantState,
          flushPendingArrivalsAndFinalize,
        );
      }

      // Non-empty model page: assess cards
      const pubIdx = buildPublishedModelsIndex(st.publishedModels);
      const arrivalsByVin = buildArrivalsIndex(st.arrivals, pubIdx);

      const assessed = parsedPage.records.map((rec) =>
        assessUrgiisCard(
          rec,
          {
            kind: "model",
            makeLabel: modelMeta.makeLabel,
            modelLabel: modelMeta.modelLabel,
            donorPath,
          },
          tenant,
          pubIdx,
        ),
      );

      if (assessed.some((a) => a.foreignSpill)) {
        return failTenant(
          "owner-or-config-changed",
          `${modelPath}: detected foreign CloudFront supplier image spill.`,
        );
      }

      const vinSigs = new Map<string, Set<string>>();
      const destVins = new Map<string, Set<string>>();

      for (const a of assessed) {
        if (a.kind === "excluded") continue;

        for (const v of a.validVinClaims) {
          const s = vinSigs.get(v) ?? new Set<string>();
          s.add(a.identitySignature);
          vinSigs.set(v, s);
        }

        if (a.destination !== null) {
          const s = destVins.get(a.destination) ?? new Set<string>();

          for (const v of a.validVinClaims) s.add(v);
          destVins.set(a.destination, s);
        }
      }

      const conflicts = new Set<string>();

      for (const [v, s] of vinSigs) if (s.size > 1) conflicts.add(v);

      for (const vs of destVins.values()) if (vs.size > 1) for (const v of vs) conflicts.add(v);

      const cars: RawRowObservation<UrgiisRow>[] = [];
      const rejected: RejectedRowObservation[] = [];
      const nextDetailRequests: PageRequest[] = [];
      const nextPendingDetailCards = { ...st.pendingDetailCards };
      const acceptedByYard = { ...st.acceptedByYard };
      const consumedArrivals = new Set(st.consumedArrivals);

      for (const a of assessed) {
        if (a.kind === "excluded") continue;
        const conflicted = a.validVinClaims.some((v) => conflicts.has(v));

        if (
          conflicted ||
          a.reasons.length > 0 ||
          a.vin === null ||
          a.year === null ||
          a.destination === null
        ) {
          const vinForReject = a.vin ?? a.validVinClaims[0] ?? null;
          const extraVins = a.validVinClaims.filter((v) => v !== vinForReject);

          rejected.push({
            yardCode: resolveRejectedYardCode(tenant, vinForReject, a.record.stock, indexedPrior),
            vin: vinForReject,
            reason: conflicted ? "same-page-identity-conflict" : a.reasons.join(","),
            context: {
              stockNumber: a.record.stock,
              partialVin: a.record.vins[0] ?? null,
              year: a.year,
              make: modelMeta.makeLabel,
              model: modelMeta.modelLabel,
              detailsUrl: a.destination,
              extraVins: extraVins.length > 0 ? extraVins : undefined,
            },
          });
          continue;
        }

        const merged = mergeMatchingArrivals(
          arrivalsByVin,
          consumedArrivals,
          a.vin,
          a.year,
          a.record.stock,
          a.leaf,
          a.destination,
          a.imageUrl,
          a.availableDate,
        );

        for (const ci of merged.consumedIndices) consumedArrivals.add(ci);

        if (tenant.sellerYards !== undefined) {
          const priorYard = resolvePriorYardForSeller(tenant, a.vin, a.destination, indexedPrior);

          if (priorYard !== null) {
            acceptedByYard[priorYard] = (acceptedByYard[priorYard] ?? 0) + 1;
            cars.push({
              yardCode: priorYard,
              identityKey: a.vin,
              row: {
                vin: a.vin,
                year: a.year,
                make: a.make,
                model: a.model,
                stockNumber: merged.stockNumber,
                imageUrl: merged.imageUrl,
                availableDate: merged.availableDate,
                detailsUrl: a.destination,
              },
            });
          } else if (
            a.record.stock !== null &&
            nextPendingDetailCards[a.destination] === undefined
          ) {
            nextPendingDetailCards[a.destination] = {
              vin: a.vin,
              year: a.year,
              make: a.make,
              model: a.model,
              stockNumber: a.record.stock,
              imageUrl: merged.imageUrl,
              availableDate: merged.availableDate,
              detailUrl: a.destination,
              emittedDetailsUrl: a.destination,
            };
            nextDetailRequests.push(
              buildTenantRequest(tenant, {
                key: `detail:${tenant.code}:${a.destination}`,
                kind: "detail",
                url: a.destination,
                allowedStatuses: [404, 410],
              }),
            );
          } else if (nextPendingDetailCards[a.destination] === undefined) {
            rejected.push({
              yardCode: resolveRejectedYardCode(tenant, a.vin, a.record.stock, indexedPrior),
              vin: a.vin,
              reason: "missing-seller-detail-url",
              context: { stockNumber: a.record.stock, year: a.year, detailsUrl: a.destination },
            });
          }
        } else {
          const yardCode = tenantPrimaryYardCode(tenant);
          acceptedByYard[yardCode] = (acceptedByYard[yardCode] ?? 0) + 1;
          cars.push({
            yardCode,
            identityKey: a.vin,
            row: {
              vin: a.vin,
              year: a.year,
              make: a.make,
              model: a.model,
              stockNumber: merged.stockNumber,
              imageUrl: merged.imageUrl,
              availableDate: merged.availableDate,
              detailsUrl: a.destination,
            },
          });
        }
      }

      const { [modelPath]: _done, ...restModels } = st.modelIndex;

      const updated: TenantCrawlState = {
        ...st,
        pendingModels: isRetry ? st.pendingModels : Math.max(0, st.pendingModels - 1),
        pendingRetries: isRetry ? Math.max(0, st.pendingRetries - 1) : st.pendingRetries,
        pendingDetails: st.pendingDetails + nextDetailRequests.length,
        coveredBadgeTotal:
          st.coveredBadgeTotal + Math.min(parsedPage.records.length, modelMeta.count),
        observedCardTotal: st.observedCardTotal + parsedPage.records.length,
        failureStreak: isRetry ? st.failureStreak : 0,
        consumedArrivals: [...consumedArrivals],
        modelIndex: restModels,
        pendingDetailCards: nextPendingDetailCards,
        acceptedByYard,
      };

      const flushed = flushPendingArrivalsAndFinalize(updated, cars, rejected);
      const nextPages = [...nextDetailRequests, ...flushed.next];
      const noPrimaryYardCars = cars.every((c) => c.yardCode !== tenantPrimaryYardCode(tenant));

      return {
        cars,
        rejected,
        empty:
          noPrimaryYardCars && flushed.unreadableSlices === undefined
            ? { kind: "confirmed-empty" }
            : undefined,
        unreadableSlices: flushed.unreadableSlices,
        next: nextPages.length > 0 ? nextPages : undefined,
        nextPlacement: "front",
        yardGuardFailures: flushed.guardFailures,
        state: setTenantState(flushed.state),
      };
    },

    onPageFailure(page, error, ctx): ReadOutcome<UrgiisRow, UrgiisState> | null {
      const parsedKey = parsePageKey(page.key);
      const tenant = tenantMap.get(parsedKey.tenantCode);

      if (tenant === undefined) return null;

      const st = ctx.state.tenants[tenant.code] ?? emptyTenantState();

      const setTenantState = (nextTenant: TenantCrawlState): UrgiisState => ({
        tenants: { ...ctx.state.tenants, [tenant.code]: nextTenant },
      });

      if (parsedKey.kind === "recheck") {
        const recheckId = parsedKey.rest;
        const pending = st.pendingRecheckCards[recheckId];

        if (pending === undefined) {
          return {
            empty: { kind: "confirmed-empty" },
            state: setTenantState(st),
          };
        }

        const { [recheckId]: _done, ...restRechecks } = st.pendingRecheckCards;
        const nextFailureStreak = st.recheckFailureStreak + 1;
        const breakerTripped = nextFailureStreak >= RECHECK_FAILURE_BREAKER_THRESHOLD;

        let nextSlices = updatePendingUnreadableSlices(
          st.unreadableSlicesPending,
          pending.yardCode,
          pending.sliceKeys,
          (entry) => ({
            ...entry,
            unresolvedCount: entry.unresolvedCount + 1,
          }),
        );

        let remainingRechecks = Math.max(0, st.pendingRechecks - 1);
        let remainingRecheckCards = restRechecks;

        if (breakerTripped) {
          for (const rem of Object.values(restRechecks)) {
            nextSlices = updatePendingUnreadableSlices(
              nextSlices,
              rem.yardCode,
              rem.sliceKeys,
              (entry) => ({
                ...entry,
                unresolvedCount: entry.unresolvedCount + 1,
              }),
            );
          }

          remainingRechecks = 0;
          remainingRecheckCards = {};
        }

        const updated: TenantCrawlState = {
          ...st,
          pendingRechecks: remainingRechecks,
          recheckFailureStreak: nextFailureStreak,
          recheckBreakerTripped: st.recheckBreakerTripped || breakerTripped,
          pendingRecheckCards: remainingRecheckCards,
          unreadableSlicesPending: nextSlices,
        };

        const tenantFinished = isTenantWorkFinished(updated);
        const finalGuard = tenantFinished ? checkTenantFinalization(tenant, updated) : null;
        const finalUnreadable = tenantFinished ? buildFinalUnreadableSlices(updated) : undefined;
        const cancelKeyPrefixes = breakerTripped ? [`recheck:${tenant.code}:`] : undefined;

        return {
          cancelKeyPrefixes,
          empty: finalUnreadable === undefined ? { kind: "confirmed-empty" } : undefined,
          unreadableSlices: finalUnreadable,
          yardGuardFailures: finalGuard ?? undefined,
          state: setTenantState(tenantFinished ? clearTenantHeavyState(updated) : updated),
        };
      }

      if (parsedKey.kind === "detail") {
        const detailUrl = parsedKey.rest;
        const pending = st.pendingDetailCards[detailUrl];

        if (pending === undefined) return null;
        const { [detailUrl]: _done, ...restPending } = st.pendingDetailCards;
        const indexedPrior = getIndexedPriorForTenant(tenant, ctx.priorRun);
        const remainingDetails = Math.max(0, st.pendingDetails - 1);

        const updated: TenantCrawlState = {
          ...st,
          pendingDetails: remainingDetails,
          pendingDetailCards: restPending,
        };

        const tenantFinished = isTenantWorkFinished(updated);
        const finalGuard = tenantFinished ? checkTenantFinalization(tenant, updated) : null;
        const finalUnreadable = tenantFinished ? buildFinalUnreadableSlices(updated) : undefined;

        return {
          rejected: [
            {
              yardCode: resolveRejectedYardCode(
                tenant,
                pending.vin,
                pending.stockNumber,
                indexedPrior,
              ),
              vin: pending.vin,
              reason: `detail-transport-failure:${error.detail}`,
              context: {
                stockNumber: pending.stockNumber,
                year: pending.year,
                detailsUrl: pending.detailUrl,
              },
            },
          ],
          empty: finalUnreadable === undefined ? { kind: "confirmed-empty" } : undefined,
          unreadableSlices: finalUnreadable,
          yardGuardFailures: finalGuard ?? undefined,
          state: setTenantState(tenantFinished ? clearTenantHeavyState(updated) : updated),
        };
      }

      // Isolate any terminal page failure to ONLY this tenant's yard(s) so the
      // remaining 17 tenants / 18 yards continue and publish cleanly.
      return {
        yardGuardFailures: holdTenantFailures(
          tenant,
          "transport-blocked",
          `${page.key}: ${error.detail}`,
        ),
        state: setTenantState(clearTenantHeavyState(st)),
      };
    },

    finalize({ state }): readonly YardGuardFailure[] | undefined {
      const failures: YardGuardFailure[] = [];

      for (const tenant of tenants) {
        const st = state.tenants[tenant.code];

        if (st === undefined) continue;

        const hasPending =
          st.pendingMenus > 0 ||
          st.pendingModels > 0 ||
          st.pendingRetries > 0 ||
          st.retryModels.length > 0 ||
          st.unreadableModels.length > 0 ||
          st.pendingDetails > 0 ||
          st.pendingRechecks > 0 ||
          Object.keys(st.pendingDetailCards).length > 0 ||
          Object.keys(st.pendingRecheckCards).length > 0;

        if (hasPending || !st.finalized) {
          failures.push(
            ...holdTenantFailures(
              tenant,
              "claimed-total-mismatch",
              `tenant finished unfinalized (finalized=${String(st.finalized)}, pendingMenus=${st.pendingMenus}, pendingModels=${st.pendingModels}, pendingRetries=${st.pendingRetries}, pendingDetails=${st.pendingDetails}, pendingRechecks=${st.pendingRechecks}).`,
            ),
          );
        }
      }

      return failures.length > 0 ? failures : undefined;
    },

    toVehicle(row, yard) {
      return VehicleResult.accepted({
        source: "urgiis",
        vin: row.vin,
        year: row.year,
        make: row.make,
        model: row.model,
        color: null,
        stockNumber: row.stockNumber,
        imageUrl: row.imageUrl,
        availableDate: row.availableDate,
        locationCode: yard.code,
        locationName: yard.name,
        locationCity: yard.city,
        state: yard.stateName,
        stateAbbr: yard.state,
        lat: yard.lat ?? 0,
        lng: yard.lng ?? 0,
        section: null,
        row: null,
        space: null,
        detailsUrl: row.detailsUrl,
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      });
    },
  };
}

interface PlannedRechecks {
  readonly requests: readonly PageRequest[];
  readonly pendingRecheckCards: { readonly [key: string]: StoredPendingRecheck };
  readonly slices: readonly StoredUnreadableSlice[];
}

function planTenantRechecks(
  tenant: UrgiisTenantConfig,
  st: TenantCrawlState,
  priorRun: PriorRunSnapshot | undefined,
  activeArrivalVins: ReadonlySet<string>,
): PlannedRechecks {
  const unreadableDonorPrefixes = new Set(st.unreadableModels.map((m) => m.donorPrefix));
  const readModelKeys = new Set<string>();

  for (const m of st.publishedModels) {
    const pref = m.donorPath.replace(/\/$/u, "");

    if (unreadableDonorPrefixes.has(pref)) continue;
    const key = sliceModelIdentityKey(m.makeLabel, m.modelLabel);

    if (key !== null) readModelKeys.add(key);
  }

  interface MutableSlice {
    readonly yardCode: string;
    readonly sliceKey: string;
    readonly make: string;
    readonly model: string;
    readonly reason: string;
    readonly badgeCount: number;
    readonly priorVehiclesIncomplete: boolean;
    unresolvedCount: number;
    readonly confirmedDepartedVins: string[];
  }

  interface CandidateRecheck {
    readonly recheckId: string;
    readonly yardCode: string;
    readonly vin: string;
    readonly year: number;
    make: string;
    model: string;
    readonly stockNumber: string | null;
    readonly imageUrl: string | null;
    readonly availableDate: string | null;
    detailUrl: string | null;
    directDetailUrl: boolean;
    readonly sliceKeys: string[];
  }

  const slices: MutableSlice[] = [];
  const sliceByYardKey = new Map<string, MutableSlice>();
  const candidatesById = new Map<string, CandidateRecheck>();

  for (const um of st.unreadableModels) {
    const sliceKey = `${tenant.origin}${um.donorPrefix}/`;
    const derivedMake = normalizeCanonicalMake(um.makeLabel);

    const derivedModel = um.modelLabel.startsWith(`${um.makeLabel} `)
      ? um.modelLabel.slice(um.makeLabel.length).trim()
      : um.modelLabel;

    for (const yard of tenant.yards) {
      const yardPriorCount = priorRun?.priorCountsByYard.get(yard.code) ?? 0;
      const yardPriorVehicles = priorRun?.priorVehiclesByYard?.get(yard.code) ?? [];

      const priorVehiclesIncomplete =
        yardPriorCount > 0 && yardPriorVehicles.length < yardPriorCount;

      const slice: MutableSlice = {
        yardCode: yard.code,
        sliceKey,
        make: um.makeLabel,
        model: um.modelLabel,
        reason: um.reason,
        badgeCount: um.count,
        priorVehiclesIncomplete,
        unresolvedCount: 0,
        confirmedDepartedVins: [],
      };

      slices.push(slice);
      sliceByYardKey.set(`${yard.code}::${sliceKey}`, slice);

      const matchedAll = matchPriorVehiclesForSlice(
        yardPriorVehicles,
        tenant,
        um.donorPrefix,
        um.makeLabel,
        um.modelLabel,
        readModelKeys,
      );

      for (const pv of matchedAll) {
        if (activeArrivalVins.has(pv.vin)) continue;

        const recheckId = `${yard.code}::${pv.vin}`;

        const candidateTarget = buildRecheckDetailUrl(
          pv,
          tenant,
          um.donorPrefix,
          um.makeLabel,
          um.modelLabel,
        );

        const existing = candidatesById.get(recheckId);

        if (existing !== undefined) {
          if (!existing.sliceKeys.includes(sliceKey)) existing.sliceKeys.push(sliceKey);

          if (
            candidateTarget !== null &&
            (existing.detailUrl === null ||
              (!existing.directDetailUrl && candidateTarget.directDetailUrl))
          ) {
            existing.detailUrl = candidateTarget.url;
            existing.directDetailUrl = candidateTarget.directDetailUrl;
            existing.make = derivedMake;
            existing.model = derivedModel;
          }
        } else {
          candidatesById.set(recheckId, {
            recheckId,
            yardCode: yard.code,
            vin: pv.vin,
            year: pv.year,
            make: derivedMake,
            model: derivedModel,
            stockNumber: pv.stockNumber,
            imageUrl: pv.imageUrl,
            availableDate: pv.availableDate,
            detailUrl: candidateTarget?.url ?? null,
            directDetailUrl: candidateTarget?.directDetailUrl ?? false,
            sliceKeys: [sliceKey],
          });
        }
      }
    }
  }

  const probeable: CandidateRecheck[] = [];

  const markCandidateUnresolved = (cand: CandidateRecheck) => {
    for (const sk of cand.sliceKeys) {
      const sl = sliceByYardKey.get(`${cand.yardCode}::${sk}`);

      if (sl !== undefined) sl.unresolvedCount += 1;
    }
  };

  for (const cand of candidatesById.values()) {
    if (cand.detailUrl !== null && cand.stockNumber !== null) probeable.push(cand);
    else markCandidateUnresolved(cand);
  }

  // Rank across ALL unreadable models of this tenant by deterministic daily hash
  // so a large unreadable model never starves smaller unreadable models.
  const rotationDay = st.startedAtDay ?? 0;

  probeable.sort((a, b) => {
    const ha = fnv1a32(`${rotationDay}:${a.vin}`);
    const hb = fnv1a32(`${rotationDay}:${b.vin}`);

    return ha !== hb ? ha - hb : a.recheckId.localeCompare(b.recheckId);
  });

  const requests: PageRequest[] = [];
  const pendingRecheckCards: Record<string, StoredPendingRecheck> = {};

  for (let i = 0; i < probeable.length; i += 1) {
    const cand = probeable[i];

    if (cand === undefined) continue;

    if (
      i < MAX_UNREADABLE_DETAIL_RECHECKS &&
      cand.detailUrl !== null &&
      cand.stockNumber !== null
    ) {
      pendingRecheckCards[cand.recheckId] = {
        yardCode: cand.yardCode,
        sliceKeys: cand.sliceKeys,
        vin: cand.vin,
        year: cand.year,
        make: cand.make,
        model: cand.model,
        stockNumber: cand.stockNumber,
        imageUrl: cand.imageUrl,
        availableDate: cand.availableDate,
        detailUrl: cand.detailUrl,
        directDetailUrl: cand.directDetailUrl,
      };
      requests.push(
        buildTenantRequest(tenant, {
          key: `recheck:${tenant.code}:${cand.recheckId}`,
          kind: "detail",
          url: cand.detailUrl,
          allowedStatuses: [404, 410],
          deferrable: false,
          maxAttempts: 1,
        }),
      );
    } else {
      markCandidateUnresolved(cand);
    }
  }

  return { requests, pendingRecheckCards, slices };
}

function handleUnreadableModel(
  tenant: UrgiisTenantConfig,
  st: TenantCrawlState,
  modelMeta: StoredModelMeta,
  isRetry: boolean,
  reason: string,
  _priorRun: PriorRunSnapshot | undefined,
  setTenantState: (next: TenantCrawlState) => UrgiisState,
  flushPendingArrivalsAndFinalize: (
    cur: TenantCrawlState,
    cars: RawRowObservation<UrgiisRow>[],
    rejected: RejectedRowObservation[],
  ) => {
    readonly next: readonly PageRequest[];
    readonly state: TenantCrawlState;
    readonly guardFailures?: readonly YardGuardFailure[] | undefined;
    readonly unreadableSlices?: readonly UnreadableSlice[] | undefined;
  },
): ReadOutcome<UrgiisRow, UrgiisState> {
  const nextStreak = isRetry ? st.failureStreak : st.failureStreak + 1;

  if (!isRetry && nextStreak >= MODEL_FAILURE_STREAK_LIMIT) {
    return {
      yardGuardFailures: holdTenantFailures(
        tenant,
        "claimed-total-mismatch",
        `${MODEL_FAILURE_STREAK_LIMIT} model pages failed in a row (${reason}).`,
      ),
      state: setTenantState(clearTenantHeavyState(st)),
    };
  }

  if (!isRetry) {
    const nextSt: TenantCrawlState = {
      ...st,
      pendingModels: Math.max(0, st.pendingModels - 1),
      failureStreak: nextStreak,
      retryModels: [...st.retryModels, modelMeta.modelPath],
    };

    const cars: RawRowObservation<UrgiisRow>[] = [];
    const rejected: RejectedRowObservation[] = [];
    const flushed = flushPendingArrivalsAndFinalize(nextSt, cars, rejected);

    return {
      cars,
      rejected,
      empty:
        cars.length === 0 && flushed.unreadableSlices === undefined
          ? { kind: "confirmed-empty" }
          : undefined,
      unreadableSlices: flushed.unreadableSlices,
      next: flushed.next.length > 0 ? flushed.next : undefined,
      nextPlacement: "front",
      yardGuardFailures: flushed.guardFailures,
      state: setTenantState(flushed.state),
    };
  }

  const nextUnreadableBadges = st.unreadableBadges + modelMeta.count;

  if (
    st.modelBadgeTotal === 0 ||
    nextUnreadableBadges * 100 > st.modelBadgeTotal * UNREADABLE_MODEL_LIMIT_PERCENT
  ) {
    return {
      yardGuardFailures: holdTenantFailures(
        tenant,
        "claimed-total-mismatch",
        `${nextUnreadableBadges}/${st.modelBadgeTotal} advertised donors are in unreadable models (>30%): ${reason}`,
      ),
      state: setTenantState(clearTenantHeavyState(st)),
    };
  }

  const donorPrefix = urgiisTenantModelRoute(modelMeta.modelPath, tenant).donorPath.replace(
    /\/$/u,
    "",
  );

  const { [modelMeta.modelPath]: _done, ...restModels } = st.modelIndex;

  const nextSt: TenantCrawlState = {
    ...st,
    pendingRetries: Math.max(0, st.pendingRetries - 1),
    unreadableBadges: nextUnreadableBadges,
    modelIndex: restModels,
    unreadableModels: [
      ...st.unreadableModels,
      {
        modelPath: modelMeta.modelPath,
        donorPrefix,
        makeLabel: modelMeta.makeLabel,
        modelLabel: modelMeta.modelLabel,
        count: modelMeta.count,
        reason,
      },
    ],
  };

  const cars: RawRowObservation<UrgiisRow>[] = [];
  const rejected: RejectedRowObservation[] = [];
  const flushed = flushPendingArrivalsAndFinalize(nextSt, cars, rejected);

  return {
    cars,
    rejected,
    empty:
      cars.length === 0 && flushed.unreadableSlices === undefined
        ? { kind: "confirmed-empty" }
        : undefined,
    unreadableSlices: flushed.unreadableSlices,
    next: flushed.next.length > 0 ? flushed.next : undefined,
    nextPlacement: "front",
    yardGuardFailures: flushed.guardFailures,
    state: setTenantState(flushed.state),
  };
}

export const URGIIS_SOURCE = createUrgiisSource();
