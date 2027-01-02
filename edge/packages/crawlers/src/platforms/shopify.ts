import {
  PageBody,
  Region,
  YardService,
  documentedOverride,
  type IngestionSource,
  type PageRequest,
  type SiteConfig,
  type SourceDefinition,
  type YardDefinition,
  pageContacts,
  type ContactField,
} from "../engine/public.ts";
import {
  defaultShopifyToVehicle,
  resolveShopifyDonors,
  type ShopifyDonorRow,
  type ShopifyEmittedRow,
  type ShopifyInventoryParseResult,
  type ShopifyOwnerCheck,
  type ShopifyValidationPolicy,
} from "./shopify-helpers.ts";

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

export type ShopifyRequestProfile = "browser" | "bot";

export type ShopifySiteSpec =
  | { readonly baseUrl: string; readonly limitsPreset: ShopifyLimitsPreset }
  | { readonly site: SiteConfig };

const BROWSER_EXTRA_HEADERS = {
  "Accept-Language": "en-US,en;q=0.9",
} as const;

export function resolveShopifyYardDefinition(
  source: IngestionSource,
  cfg: ShopifyYardConfig,
): YardDefinition {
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

export function buildShopifySiteConfig(baseUrl: string, preset: ShopifyLimitsPreset): SiteConfig {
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
          "Large storefront JSON vehicle feeds can grow up to 8 MiB.",
        ),
        maxPagesPerChunk: documentedOverride(
          12,
          "12 pages at 12s spacing fit comfortably inside the 180s chunk wall budget.",
        ),
        notReadMaxRatio: documentedOverride(
          0.1,
          "Single-yard Shopify catalogs enforce a 10% rejection cap so small-yard breakage holds immediately.",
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
        notReadMaxRatio: documentedOverride(
          0.1,
          "Single-yard Shopify catalogs enforce a 10% rejection cap so small-yard breakage holds immediately.",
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
      notReadMaxRatio: documentedOverride(
        0.1,
        "Single-yard Shopify catalogs enforce a 10% rejection cap so small-yard breakage holds immediately.",
      ),
    },
  };
}

function resolveShopifySite(spec: ShopifySiteSpec): SiteConfig {
  return "site" in spec ? spec.site : buildShopifySiteConfig(spec.baseUrl, spec.limitsPreset);
}

export function buildShopifyPageRequest(input: {
  readonly key: string;
  readonly kind: PageRequest["kind"];
  readonly url: string;
  readonly expectedMime: PageRequest["expectedMime"];
  readonly yardCode: string;
  readonly requestProfile: ShopifyRequestProfile;
  readonly deferrableStatuses?: readonly number[] | undefined;
}): PageRequest {
  const base: PageRequest = {
    key: input.key,
    kind: input.kind,
    url: input.url,
    method: "GET",
    expectedMime: input.expectedMime,
    userAgentProfile: input.requestProfile,
    followRedirects: false,
    deferrableStatuses: input.deferrableStatuses ?? [503],
    yardCode: input.yardCode,
  };

  return input.requestProfile === "browser"
    ? { ...base, extraHeaders: BROWSER_EXTRA_HEADERS }
    : base;
}

export type ShopifySingleCatalogConfig = ShopifySiteSpec & {
  readonly source: IngestionSource;
  readonly requestProfile: ShopifyRequestProfile;
  readonly yard: ShopifyYardConfig;
  readonly ownerUrl: string;
  readonly catalogUrl: string;
  readonly catalogMime: "text/html" | "application/json";
  readonly validation: ShopifyValidationPolicy;
  readonly parseOwner: (raw: string) => ShopifyOwnerCheck;
  /** Yard contact details the owner page shows. */
  readonly contactFields?: readonly ContactField[] | undefined;
  readonly parseInventory: (raw: string) => ShopifyInventoryParseResult;
};

/**
 * Single-catalog Shopify yard source: validates the physical yard owner page,
 * then fetches and reconciles one complete HTML or JSON donor catalog.
 */
export function createShopifySingleCatalogSource(
  config: ShopifySingleCatalogConfig,
): SourceDefinition<ShopifyEmittedRow, undefined> {
  const yard = resolveShopifyYardDefinition(config.source, config.yard);

  const ownerReq = buildShopifyPageRequest({
    key: `${config.source}:owner`,
    kind: "owner-guard",
    url: config.ownerUrl,
    expectedMime: "text/html",
    yardCode: yard.code,
    requestProfile: config.requestProfile,
  });

  const catalogReq = buildShopifyPageRequest({
    key: `${config.source}:catalog`,
    kind: "listing",
    url: config.catalogUrl,
    expectedMime: config.catalogMime,
    yardCode: yard.code,
    requestProfile: config.requestProfile,
  });

  return {
    source: config.source,
    yards: { kind: "static", yards: [yard] },
    site: resolveShopifySite(config),
    start: () => ({ pages: [ownerReq], initialState: undefined }),
    read(page, body) {
      const raw = PageBody.readText(body);

      if (page.kind === "owner-guard") {
        const check = config.parseOwner(raw);

        return check.ok
          ? {
              contacts: pageContacts(yard.code, raw, config.contactFields),
              next: [catalogReq],
            }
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
    toVehicle: (row, y) => defaultShopifyToVehicle(config.source, row, y, config.validation),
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

export type ShopifyCatalogDetailConfig = ShopifySiteSpec & {
  readonly source: IngestionSource;
  readonly requestProfile: ShopifyRequestProfile;
  readonly yard: ShopifyYardConfig;
  readonly ownerUrl: string;
  readonly catalogUrl: string;
  readonly validation: ShopifyValidationPolicy;
  readonly parseOwner: (raw: string) => ShopifyOwnerCheck;
  /** Yard contact details the owner page shows. */
  readonly contactFields?: readonly ContactField[] | undefined;
  readonly parseCatalogPage: (raw: string, url: string) => ShopifyCatalogDirectoryPage;
  readonly parseDetail: (raw: string, card: ShopifyCatalogCard) => ShopifyDonorRow;
};

/**
 * Catalog-then-detail Shopify source (e.g. Alshned, oeM Garage): validates the
 * owner page, collects the complete ordered catalog frontier (single or
 * paginated), fetches each donor detail page, and resolves intra-yard conflicts
 * on the final donor page before emitting.
 */
export function createShopifyCatalogDetailSource(
  config: ShopifyCatalogDetailConfig,
): SourceDefinition<ShopifyEmittedRow, ShopifyCatalogDetailState> {
  const yard = resolveShopifyYardDefinition(config.source, config.yard);

  const ownerReq = buildShopifyPageRequest({
    key: `${config.source}:owner`,
    kind: "owner-guard",
    url: config.ownerUrl,
    expectedMime: "text/html",
    yardCode: yard.code,
    requestProfile: config.requestProfile,
  });

  const catalogReq = (url: string, pageNum: number): PageRequest =>
    buildShopifyPageRequest({
      key: `${config.source}:catalog:${pageNum}`,
      kind: "directory",
      url,
      expectedMime: "text/html",
      yardCode: yard.code,
      requestProfile: config.requestProfile,
    });

  const detailReq = (card: ShopifyCatalogCard, index: number): PageRequest =>
    buildShopifyPageRequest({
      key: `${config.source}:detail:${index}:${card.id}`,
      kind: "detail",
      url: card.url,
      expectedMime: "text/html",
      yardCode: yard.code,
      requestProfile: config.requestProfile,
    });

  return {
    source: config.source,
    yards: { kind: "static", yards: [yard] },
    site: resolveShopifySite(config),
    start: () => ({
      pages: [ownerReq],
      initialState: { expectedTotal: null, expectedLastPage: null, cards: [], donors: [] },
    }),
    read(page, body, ctx) {
      const raw = PageBody.readText(body);

      if (page.kind === "owner-guard") {
        const check = config.parseOwner(raw);

        return check.ok
          ? {
              contacts: pageContacts(yard.code, raw, config.contactFields),
              next: [catalogReq(config.catalogUrl, 1)],
            }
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
    toVehicle: (row, y) => defaultShopifyToVehicle(config.source, row, y, config.validation),
  };
}
