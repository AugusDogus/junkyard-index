import { DUTCHERS_SCOPE } from "./dutchers-yard-metadata";
import { HTP_ORIGIN, HTP_SUPPLIERS } from "./heavytruckparts-yard-metadata";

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
) {
  const url = URL.parse(target);
  if (!url || url.href !== target || url.username || url.password || url.hash)
    return false;

  const suppliers = truckSuppliers.get(source);
  if (!suppliers) return url.origin === origin && !url.search;
  if (method !== "GET" || hasBody || origin !== HTP_ORIGIN) return false;
  if (source === "dutchers" && target === DUTCHERS_SCOPE) return true;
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
