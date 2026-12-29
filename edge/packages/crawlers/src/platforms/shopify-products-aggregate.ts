import {
  PageBody,
  VehicleResult,
  type IngestionSource,
  type JsonValue,
  type PageRequest,
  type SourceDefinition,
} from "../engine/public.ts";
import {
  defaultShopifyToVehicle,
  resolveShopifyDonors,
  type ShopifyDonorRow,
  type ShopifyEmittedRow,
  type ShopifyValidationPolicy,
} from "./shopify-helpers.ts";
import {
  buildShopifyPageRequest,
  buildShopifySiteConfig,
  resolveShopifyYardDefinition,
  type ShopifyLimitsPreset,
  type ShopifyRequestProfile,
  type ShopifyYardConfig,
} from "./shopify.ts";

interface ShopifyMissingVinGuard {
  readonly minProducts: number;
  readonly maxRatio: number;
}

export interface ShopifyProductsAggregateConfig<TAcc extends JsonValue> {
  readonly source: IngestionSource;
  readonly baseUrl: string;
  readonly limitsPreset: ShopifyLimitsPreset;
  readonly requestProfile: ShopifyRequestProfile;
  readonly yard: ShopifyYardConfig;
  readonly pageLimit: number;
  readonly maxPages: number;
  readonly pageUrl: (page: number) => string;
  readonly pageDeferrableStatuses?: readonly number[] | undefined;
  readonly maxMissingVinRatio?: ShopifyMissingVinGuard | undefined;
  readonly validation: ShopifyValidationPolicy;
  readonly initialAcc: () => TAcc;
  readonly foldPage: (
    acc: TAcc,
    raw: string,
    page: number,
  ) => {
    readonly productCount: number;
    readonly productsWithoutVin: number;
    readonly acc: TAcc;
  };
  readonly finalizeAcc: (acc: TAcc) => readonly ShopifyDonorRow[];
}

export type ShopifyProductsAggregateState<TAcc extends JsonValue> = {
  readonly productsProcessed: number;
  readonly productsWithoutVin: number;
  readonly lastPageCount: number | null;
  readonly shortPageSeen: { readonly page: number; readonly count: number } | null;
  readonly acc: TAcc;
};

const EXACT_BOUNDARY_MIN_PRIOR_RATIO = 0.85;

function parseProductsPageKey(
  source: string,
  key: string,
): { readonly pageNumber: number; readonly isConfirm: boolean } | null {
  const prefix = `${source}:products:`;

  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const isConfirm = rest.endsWith(":confirm");
  const numStr = isConfirm ? rest.slice(0, -":confirm".length) : rest;
  const pageNumber = Number(numStr);

  return Number.isSafeInteger(pageNumber) && pageNumber >= 1 ? { pageNumber, isConfirm } : null;
}

/**
 * Paginated Shopify `/products.json` parts-to-donor aggregator (e.g. J & J Auto
 * Wrecking): walks pages 1..N with fail-closed guards against mid-catalog short
 * pages, transient or suspicious empty pages immediately after a full page, and
 * abnormal missing-VIN spikes from stripped tags.
 */
export function createShopifyProductsAggregateSource<TAcc extends JsonValue>(
  config: ShopifyProductsAggregateConfig<TAcc>,
): SourceDefinition<ShopifyEmittedRow, ShopifyProductsAggregateState<TAcc>> {
  const yard = resolveShopifyYardDefinition(config.source, config.yard);

  const pageReq = (page: number, confirm = false): PageRequest =>
    buildShopifyPageRequest({
      key: confirm
        ? `${config.source}:products:${page}:confirm`
        : `${config.source}:products:${page}`,
      kind: "listing",
      url: config.pageUrl(page),
      expectedMime: "application/json",
      yardCode: yard.code,
      requestProfile: config.requestProfile,
      deferrableStatuses: config.pageDeferrableStatuses ?? [503],
    });

  const resetState = (
    productsProcessed: number,
    productsWithoutVin: number,
    lastPageCount: number | null,
    shortPageSeen: { readonly page: number; readonly count: number } | null,
  ): ShopifyProductsAggregateState<TAcc> => ({
    productsProcessed,
    productsWithoutVin,
    lastPageCount,
    shortPageSeen,
    acc: config.initialAcc(),
  });

  return {
    source: config.source,
    yards: { kind: "static", yards: [yard] },
    site: buildShopifySiteConfig(config.baseUrl, config.limitsPreset),
    start: () => ({
      pages: [pageReq(1)],
      initialState: {
        productsProcessed: 0,
        productsWithoutVin: 0,
        lastPageCount: null,
        shortPageSeen: null,
        acc: config.initialAcc(),
      },
    }),
    read(page, body, ctx) {
      const parsedKey = parseProductsPageKey(config.source, page.key);

      if (parsedKey === null) {
        throw new Error(`Unexpected ${config.source} page key "${page.key}".`);
      }

      const { pageNumber, isConfirm } = parsedKey;
      const folded = config.foldPage(ctx.state.acc, PageBody.readText(body), pageNumber);

      if (isConfirm) {
        if (folded.productCount > 0) {
          throw new Error(
            `${config.source} page ${pageNumber} returned 0 products on first read and ${folded.productCount} on confirmation re-check; refusing transient empty truncation.`,
          );
        }
      } else if (folded.productCount === 0) {
        if (ctx.state.productsProcessed === 0) {
          return {
            empty: {
              kind: "transient-empty",
              reason: `${config.source} products.json page 1 returned 0 products.`,
            },
          };
        }

        // An empty page immediately after a full page is suspicious (normal EOF
        // follows a short final page < pageLimit). Re-check this exact page once
        // before accepting EOF.
        if (ctx.state.lastPageCount === config.pageLimit) {
          return {
            next: [pageReq(pageNumber, true)],
            empty: { kind: "confirmed-empty" },
            state: ctx.state,
          };
        }
      }

      if (folded.productCount === 0) {
        const missingGuard = config.maxMissingVinRatio;

        if (
          missingGuard !== undefined &&
          ctx.state.productsProcessed >= missingGuard.minProducts &&
          ctx.state.productsWithoutVin / ctx.state.productsProcessed > missingGuard.maxRatio
        ) {
          const pct = ((ctx.state.productsWithoutVin / ctx.state.productsProcessed) * 100).toFixed(
            1,
          );

          throw new Error(
            `${config.source} products missing a parseable VIN reached ${ctx.state.productsWithoutVin}/${ctx.state.productsProcessed} (${pct}% > ${Math.round(missingGuard.maxRatio * 1000) / 10}% cap); refusing likely tag-stripping regression.`,
          );
        }

        const donors = config.finalizeAcc(folded.acc);
        const fetchedYear = new Date(body.fetchedAt).getUTCFullYear();
        const resolved = resolveShopifyDonors(yard.code, donors, fetchedYear);

        if (isConfirm) {
          const priorCount = Math.max(
            ctx.priorRun?.priorCountsByYard.get(yard.code) ?? 0,
            ctx.priorRun?.priorVehiclesByYard?.get(yard.code)?.length ?? 0,
          );

          if (priorCount > 0) {
            const acceptedCount = resolved.cars.filter((car) =>
              VehicleResult.$is("Accepted")(
                defaultShopifyToVehicle(config.source, car.row, yard, config.validation),
              ),
            ).length;

            if (acceptedCount < Math.floor(priorCount * EXACT_BOUNDARY_MIN_PRIOR_RATIO)) {
              throw new Error(
                `${config.source} confirmed empty page ${pageNumber} immediately after a full ${config.pageLimit}-product page with only ${acceptedCount} accepted donors vs ${priorCount} prior live vehicles; refusing suspicious exact-boundary truncation.`,
              );
            }
          }
        }

        if (resolved.cars.length === 0 && resolved.rejected.length === 0) {
          return {
            empty: {
              kind: "transient-empty",
              reason: `${config.source} product aggregate produced 0 donor rows.`,
            },
            state: resetState(
              ctx.state.productsProcessed,
              ctx.state.productsWithoutVin,
              ctx.state.lastPageCount,
              ctx.state.shortPageSeen,
            ),
          };
        }

        return {
          cars: resolved.cars,
          rejected: resolved.rejected,
          state: resetState(
            ctx.state.productsProcessed,
            ctx.state.productsWithoutVin,
            ctx.state.lastPageCount,
            ctx.state.shortPageSeen,
          ),
        };
      }

      if (ctx.state.shortPageSeen !== null) {
        throw new Error(
          `${config.source} page ${pageNumber} returned ${folded.productCount} products after short page ${ctx.state.shortPageSeen.page} (${ctx.state.shortPageSeen.count}/${config.pageLimit}); refusing potentially truncated catalog.`,
        );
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
          productsWithoutVin: ctx.state.productsWithoutVin + folded.productsWithoutVin,
          lastPageCount: folded.productCount,
          shortPageSeen:
            folded.productCount < config.pageLimit
              ? { page: pageNumber, count: folded.productCount }
              : null,
          acc: folded.acc,
        },
      };
    },
    toVehicle: (row, y) => defaultShopifyToVehicle(config.source, row, y, config.validation),
  };
}
