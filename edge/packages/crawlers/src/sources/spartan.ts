import {
  PageBody,
  Schema,
  pageContacts,
  type PageRequest,
  type SourceDefinition,
} from "../engine/public.ts";
import {
  defaultShopifyToVehicle,
  resolveShopifyDonors,
  shopifyDonorConflictSignature,
  shopifyHtmlText,
  validateShopifyDocument,
  type ShopifyDonorRow,
  type ShopifyEmittedRow,
  type ShopifyValidationPolicy,
} from "../platforms/shopify-helpers.ts";
import {
  buildShopifyPageRequest,
  buildShopifySiteConfig,
  resolveShopifyYardDefinition,
} from "../platforms/shopify.ts";

const ORIGIN = "https://www.spartanauto.parts";
const OWNER_URL = `${ORIGIN}/auto-catalog`;
const API_URL = "https://api.spartanauto.parts/api/vehicles";
const IMAGE_ORIGIN = "https://api.spartanauto.parts";

const IMAGE_PATH_RE = /^\/storage\/vehicles\/[a-zA-Z0-9_.-]+$/u;

const RawDonorSchema = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  type: Schema.Literals(["auto", "truck"]),
  stock: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(100)))),
  vin: Schema.String.check(Schema.isMaxLength(100)),
  year: Schema.Int.check(Schema.isBetween({ minimum: 1886, maximum: 2100 })),
  make: Schema.String.check(Schema.isMaxLength(100)),
  model: Schema.String.check(Schema.isMaxLength(300)),
  color: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(200)))),
  images: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(Schema.String.check(Schema.isPattern(IMAGE_PATH_RE))).check(
        Schema.isMaxLength(256),
      ),
    ),
  ),
});

const SpartanPageSchema = Schema.Struct({
  data: Schema.Array(RawDonorSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
  meta: Schema.Struct({
    current_page: Schema.Int,
    last_page: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })),
    per_page: Schema.Literal(12),
    from: Schema.Int,
    to: Schema.Int,
    total: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2400 })),
  }),
});

const decodePage = Schema.decodeUnknownSync(Schema.fromJsonString(SpartanPageSchema));

export interface SpartanParsedPage {
  readonly donors: readonly ShopifyDonorRow[];
  readonly partitionTotal: number;
  readonly lastPage: number;
  readonly next: { readonly partition: "auto" | "truck"; readonly page: number } | null;
}

type SpartanPaginationState = {
  readonly partitionTotals: Readonly<
    Record<string, { readonly total: number; readonly lastPage: number }>
  >;
  readonly seenIds: readonly string[];
  readonly donors: readonly ShopifyDonorRow[];
};

const SPARTAN_VALIDATION: ShopifyValidationPolicy = {
  requireVinCheckDigit: true,
};

const SPARTAN_YARD = resolveShopifyYardDefinition("spartan", {
  code: "inman",
  name: "Spartan Auto & Heavy Truck Parts",
  operator: "Spartan Auto & Heavy Truck Parts",
  address: "1555 Bishop Road",
  city: "Inman",
  state: "SC",
  stateName: "South Carolina",
  postalCode: "29349",
  phone: "864-529-9400",
  email: "spartanautoparts@gmail.com",
  websiteUrl: `${ORIGIN}/`,
  lat: 35.0532148,
  lng: -82.0641628,
  initialMinimumCount: 323,
});

function parsePartitionPageKey(
  key: string,
): { readonly partition: string; readonly page: number } | null {
  const prefix = "spartan:page:";

  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const sep = rest.lastIndexOf(":");

  if (sep <= 0) return null;
  const partition = rest.slice(0, sep);
  const page = Number(rest.slice(sep + 1));

  return Number.isSafeInteger(page) && page >= 1 ? { partition, page } : null;
}

export function parseSpartanOwner(raw: string) {
  const text = shopifyHtmlText(validateShopifyDocument(raw));

  if (!text.includes("Spartan Auto")) {
    return { ok: false as const, detail: "Spartan catalog no longer names the yard." };
  }

  return { ok: true as const };
}

export function parseSpartanPage(raw: string, partition: string, page: number): SpartanParsedPage {
  if (partition !== "auto" && partition !== "truck") {
    throw new Error(`Invalid Spartan partition "${partition}".`);
  }

  const parsed = decodePage(raw);
  const m = parsed.meta;

  if (
    m.current_page !== page ||
    m.last_page !== Math.ceil(m.total / 12) ||
    page > m.last_page ||
    m.from !== (page - 1) * 12 + 1 ||
    m.to !== Math.min(page * 12, m.total) ||
    parsed.data.length !== m.to - m.from + 1 ||
    parsed.data.some((row) => row.type !== partition)
  ) {
    throw new Error(`Spartan ${partition} page ${page} has incomplete or foreign membership.`);
  }

  const donors = parsed.data.map((row): ShopifyDonorRow => {
    const year = String(row.year);

    const stockNumber =
      row.stock !== undefined && row.stock !== null && row.stock.length > 0 ? row.stock : null;

    const detailsUrl = `${ORIGIN}/${row.type}-catalog/${row.id}`;
    const firstImg = row.images?.[0] ?? null;

    return {
      id: String(row.id),
      vin: row.vin,
      year,
      make: row.make,
      model: row.model,
      status: "active",
      reasons: [],
      detailsUrl,
      imageUrl: firstImg !== null ? `${IMAGE_ORIGIN}${firstImg}` : null,
      color: row.color ?? null,
      stockNumber,
      conflictSignature: shopifyDonorConflictSignature({
        year,
        make: row.make,
        model: row.model,
        status: "active",
        stockNumber,
        detailsUrl,
      }),
    };
  });

  const next: SpartanParsedPage["next"] =
    page < m.last_page
      ? { partition, page: page + 1 }
      : partition === "auto"
        ? { partition: "truck", page: 1 }
        : null;

  return {
    donors,
    partitionTotal: m.total,
    lastPage: m.last_page,
    next,
  };
}

const ownerReq: PageRequest = buildShopifyPageRequest({
  key: "spartan:owner",
  kind: "owner-guard",
  url: OWNER_URL,
  expectedMime: "text/html",
  yardCode: SPARTAN_YARD.code,
  requestProfile: "browser",
});

const pageReq = (partition: "auto" | "truck", page: number): PageRequest =>
  buildShopifyPageRequest({
    key: `spartan:page:${partition}:${page}`,
    kind: "listing",
    url: `${API_URL}?type=${partition}&page=${page}`,
    expectedMime: "application/json",
    yardCode: SPARTAN_YARD.code,
    requestProfile: "browser",
    deferrableStatuses: [403, 503],
  });

export const SPARTAN_SOURCE: SourceDefinition<ShopifyEmittedRow, SpartanPaginationState> = {
  source: "spartan",
  yards: { kind: "static", yards: [SPARTAN_YARD] },
  site: buildShopifySiteConfig(ORIGIN, "shopify-12s"),
  start: () => ({
    pages: [ownerReq],
    initialState: { partitionTotals: {}, seenIds: [], donors: [] },
  }),
  read(page, body, ctx) {
    const raw = PageBody.readText(body);

    if (page.kind === "owner-guard") {
      const check = parseSpartanOwner(raw);

      return check.ok
        ? {
            contacts: pageContacts(SPARTAN_YARD.code, raw, ["address", "postalCode", "phone"]),
            next: [pageReq("auto", 1)],
          }
        : {
            yardGuardFailure: {
              yardCode: SPARTAN_YARD.code,
              reason: "owner-or-config-changed",
              detail: check.detail,
            },
          };
    }

    const coords = parsePartitionPageKey(page.key);

    if (coords === null) {
      throw new Error(`Unexpected spartan page key "${page.key}".`);
    }

    const parsed = parseSpartanPage(raw, coords.partition, coords.page);
    const prevPartition = ctx.state.partitionTotals[coords.partition];

    if (
      prevPartition !== undefined &&
      (prevPartition.total !== parsed.partitionTotal || prevPartition.lastPage !== parsed.lastPage)
    ) {
      throw new Error(
        `spartan ${coords.partition} partition totals drifted mid-crawl (${prevPartition.total} -> ${parsed.partitionTotal}).`,
      );
    }

    const seenSet = new Set(ctx.state.seenIds);
    const nextSeenIds = [...ctx.state.seenIds];

    for (const donor of parsed.donors) {
      if (seenSet.has(donor.id)) {
        throw new Error(`spartan repeated donor destination "${donor.id}" across pages.`);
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
    const resolved = resolveShopifyDonors(SPARTAN_YARD.code, allDonors, fetchedYear);

    if (resolved.cars.length === 0 && resolved.rejected.length === 0) {
      return {
        empty: {
          kind: "transient-empty",
          reason: "spartan paginated catalog produced 0 active donor rows.",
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
  toVehicle: (row, y) => defaultShopifyToVehicle("spartan", row, y, SPARTAN_VALIDATION),
};
