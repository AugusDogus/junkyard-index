import { tritownTarget } from "./tritown-target";
import { TRITOWN_ORIGIN, TRITOWN_YARD } from "./tritown-yard-metadata";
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
) {
  if (source === "tritown") return typeof tritownTarget(target) === "number";
  return vinplusPublicReceiptTarget(source, target, method) !== "guard";
}
