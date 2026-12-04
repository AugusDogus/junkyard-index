import {
  GOPULLIT_ORIGIN,
  gopullitPageNumber,
  emptyGopullitPage,
} from "./gopullit-pages";
import {
  NVPAP_CONTACT_PATH,
  NVPAP_STOCK_PATH,
  NVPAP_ORIGIN,
} from "./nvpap-yard-metadata";
import { pontiacReceiptTarget } from "./pontiac-receipt-target";
import { PONTIAC_YARD } from "./pontiac-yard-metadata";
import { tritownTarget } from "./tritown-target";
import { TRITOWN_ORIGIN, TRITOWN_YARD } from "./tritown-yard-metadata";
import { BYOT_YARDS } from "./byot-configuration";
import { BYOT_ARRIVALS_URL, BYOT_ORIGIN, BYOT_QUERIES } from "./byot-directory";
import {
  IPULLUPULL_DIRECTORY_URL,
  IPULLUPULL_EXPORT_URL,
  IPULLUPULL_MAX_CATALOG_RECORDS,
  IPULLUPULL_MEDIA_PAGE_SIZE,
  IPULLUPULL_ORIGIN,
  ipullUPullMediaUrl,
} from "./ipullupull-controls";
import {
  vinplusPublicReceiptSource,
  vinplusPublicReceiptTarget,
} from "./vinplus-public-receipt-targets";
import { DUTCHERS_SCOPE } from "./dutchers-yard-metadata";
import { fenixPageUrl } from "./fenix-parser";
import {
  FENIX_INVENTORY_URL,
  FENIX_ORIGIN,
  FENIX_YARD_CODES,
} from "./fenix-yard-metadata";
import { HTP_ORIGIN, HTP_SUPPLIERS } from "./heavytruckparts-yard-metadata";
import {
  isWeberbrothersDonorUrl,
  weberbrothersListingPage,
} from "./weberbrothers-parser";
import {
  WEBERBROTHERS_ORIGIN,
  WEBERBROTHERS_YARD,
} from "./weberbrothers-yard-metadata";
import { SANDW_CENSUS_REQUESTS, SANDW_YARD } from "./sandw-yard-metadata";

const byotYards = new Set<string>(BYOT_YARDS.map(({ code }) => code));
const byotQueries = new Set(
  BYOT_QUERIES.map(({ make, model }) => JSON.stringify([make, model])),
);

function byotTarget(url: URL, yard: string | undefined) {
  if (!yard || !byotYards.has(yard)) return false;
  if (url.href === BYOT_ARRIVALS_URL) return true;
  const make = url.searchParams.get("make");
  const model = url.searchParams.get("model");
  return (
    make !== null &&
    model !== null &&
    byotQueries.has(JSON.stringify([make, model])) &&
    url.href ===
      BYOT_ORIGIN +
        "/search/vehicles?" +
        new URLSearchParams({ location: yard, make, model, source: "website" })
  );
}

const ipullUPullYards = new Map(
  ["fresno-ca", "pomona-ca", "sacramento-ca", "stockton-ca"].map((slug) => [
    `/locations/${slug}/`,
    `IPULLUPULL-${slug.toUpperCase()}`,
  ]),
);

function ipullUPullTarget(url: URL, yard: string | undefined) {
  if (yard !== undefined)
    return !url.search && ipullUPullYards.get(url.pathname) === yard;
  if (
    url.href === IPULLUPULL_DIRECTORY_URL ||
    url.href === IPULLUPULL_EXPORT_URL
  )
    return true;
  const page = Number(url.searchParams.get("ipull_inventory_pricing_page"));
  return (
    Number.isInteger(page) &&
    page >= 1 &&
    page <=
      Math.ceil(IPULLUPULL_MAX_CATALOG_RECORDS / IPULLUPULL_MEDIA_PAGE_SIZE) &&
    url.href === ipullUPullMediaUrl(page)
  );
}

const truckSuppliers = new Map<string, ReadonlySet<string>>([
  ["cstruck", new Set(["7131988"])],
  ["dutchers", new Set(["3987345"])],
  ["heavytruckparts", new Set(HTP_SUPPLIERS.map(({ supplier }) => supplier))],
]);

const catalogControls = new Map([
  ["SortBy", /^(year|make)$/],
  ["Order", /^asc$/],
  ["page", /^[1-9][0-9]?$/],
  ["year_start", /^\d{4}$/],
  ["year_end", /^\d{4}$/],
]);

export function ordinaryProviderTargetAllowed(
  source: string,
  origin: string,
  target: string,
  method: "GET" | "POST",
  hasBody: boolean,
  yard?: string,
) {
  const url = URL.parse(target);
  if (!url || url.href !== target || url.username || url.password || url.hash)
    return false;

  if (vinplusPublicReceiptSource(source))
    return (
      (method === "POST") === hasBody &&
      vinplusPublicReceiptTarget(source, target, method) !== undefined
    );

  const suppliers = truckSuppliers.get(source);
  if (suppliers)
    return (
      method === "GET" &&
      !hasBody &&
      origin === HTP_ORIGIN &&
      ((source === "dutchers" && target === DUTCHERS_SCOPE) ||
        truckCatalogTarget(url, suppliers))
    );

  if (url.origin !== origin) return false;
  if (source === "pontiac")
    return (
      method === "GET" &&
      !hasBody &&
      yard === PONTIAC_YARD.code &&
      pontiacReceiptTarget(url)
    );

  if (source === "nvpap")
    return (
      origin === NVPAP_ORIGIN &&
      ((method === "GET" &&
        !hasBody &&
        yard === undefined &&
        target === origin + NVPAP_CONTACT_PATH) ||
        (method === "POST" &&
          hasBody &&
          (yard === "1074" || yard === "1075") &&
          target === origin + NVPAP_STOCK_PATH))
    );

  if (source === "tritown")
    return (
      method === "GET" &&
      !hasBody &&
      origin === TRITOWN_ORIGIN &&
      yard === TRITOWN_YARD.code &&
      tritownTarget(target) !== null
    );

  if (source === "sandw")
    return (
      method === "GET" &&
      !hasBody &&
      yard === SANDW_YARD.code &&
      SANDW_CENSUS_REQUESTS.includes(target)
    );

  if (source === "gopullit")
    return (
      method === "GET" &&
      !hasBody &&
      yard === undefined &&
      origin === GOPULLIT_ORIGIN &&
      gopullitPageNumber(target) !== null
    );

  if (source === "byot")
    return (
      method === "GET" &&
      !hasBody &&
      origin === BYOT_ORIGIN &&
      byotTarget(url, yard)
    );

  if (source === "ipullupull")
    return (
      method === "GET" &&
      !hasBody &&
      origin === IPULLUPULL_ORIGIN &&
      ipullUPullTarget(url, yard)
    );

  if (source === "weberbrothers")
    return (
      method === "GET" &&
      !hasBody &&
      origin === WEBERBROTHERS_ORIGIN &&
      yard === WEBERBROTHERS_YARD.code &&
      (weberbrothersListingPage(target) !== null ||
        isWeberbrothersDonorUrl(target))
    );

  if (source === "fenix") {
    const order = url.searchParams.get("sort_direction");
    const page = url.searchParams.get("pg") ?? "";
    return (
      method === "GET" &&
      !hasBody &&
      origin === FENIX_ORIGIN &&
      FENIX_YARD_CODES.some((code) => code === yard) &&
      (target === FENIX_INVENTORY_URL ||
        ((order === "ASC" || order === "DESC") &&
          /^[1-9]\d{0,2}$/.test(page) &&
          target === fenixPageUrl(order, Number(page))))
    );
  }

  return !url.search;
}

function truckCatalogTarget(url: URL, suppliers: ReadonlySet<string>) {
  if (url.origin !== HTP_ORIGIN) return false;

  const [supplier, store, ...controls] = url.searchParams;
  if (
    supplier?.[0] !== "fltpc" ||
    !suppliers.has(supplier[1]) ||
    store?.[0] !== "store" ||
    store[1] !== "1"
  )
    return false;
  if (url.pathname === "/search.php") return controls.length === 0;
  return (
    /^\/search\/[A-Za-z0-9_-]+\/Any\/Complete-Vehicle$/.test(url.pathname) &&
    new Set(controls.map(([key]) => key)).size === controls.length &&
    controls.every(([key, value]) => catalogControls.get(key)?.test(value))
  );
}

export function ordinaryProviderCountsPage(
  source: string,
  target: string,
  method: "GET" | "POST",
  text?: string,
) {
  if (source === "nvpap")
    return method === "POST" && target === NVPAP_ORIGIN + NVPAP_STOCK_PATH;
  if (source === "gopullit")
    return text !== undefined && !emptyGopullitPage(text);
  if (source === "tritown") return typeof tritownTarget(target) === "number";
  if (source === "ipullupull") return target === IPULLUPULL_EXPORT_URL;
  return vinplusPublicReceiptTarget(source, target, method) !== "guard";
}
