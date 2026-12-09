import type { Yard } from "~/lib/yard";

export interface HtpSupplier {
  code: string;
  supplier: string;
  store: string;
  itemCategory: string;
  title: string;
  location: string;
  minimum: number;
  storeClaims: readonly string[];
  yard: Yard;
}

// Three Census Public_AR_Current exact-address interpolations and two OSM
// house-address matches (Crest way 546691786, American way 274202609).
// Original geocoder responses and request receipts are saved in the test corpus.
export const HTP_SUPPLIERS = [
  {
    code: "rydemore",
    supplier: "4594927",
    store: "1",
    itemCategory: "Complete-Vehicle",
    title: "Complete Vehicle",
    location:
      "Sold by: Rydemore Heavy Duty Truck Parts Inc Location: FITCHBURG MA",
    minimum: 2,
    storeClaims: [
      "Rydemore Heavy Duty Truck Parts Inc",
      "88 BENSON STREET",
      "FITCHBURG, MA 01420",
    ],
    yard: {
      source: "heavytruckparts",
      code: "rydemore",
      name: "Rydemore Heavy Duty Truck Parts Inc",
      operator: "Rydemore Heavy Duty Truck Parts Inc",
      address: "88 BENSON STREET",
      city: "Fitchburg",
      state: "MA",
      postalCode: "01420",
      phone: "+19783421100",
      email: null,
      lat: 42.561581075475,
      lng: -71.77343412799,
      websiteUrl:
        "https://www.heavytruckparts.net/search.php?fltpc=4594927&store=1",
    },
  },
  {
    code: "westside",
    supplier: "7641244",
    store: "1",
    itemCategory: "Complete-Vehicle",
    title: "Complete Vehicle",
    location: "Sold by: West Side Truck Parts Location: OWENSBORO KY",
    minimum: 188,
    storeClaims: [
      "West Side Truck Parts",
      "1120 Crabtree ave.",
      "OWENSBORO, KY 42301",
    ],
    yard: {
      source: "heavytruckparts",
      code: "westside",
      name: "West Side Truck Parts",
      operator: "West Side Truck Parts",
      address: "1120 Crabtree ave.",
      city: "Owensboro",
      state: "KY",
      postalCode: "42301",
      phone: "+18002320222",
      email: null,
      lat: 37.764039537182,
      lng: -87.13434411735,
      websiteUrl:
        "https://www.heavytruckparts.net/search.php?fltpc=7641244&store=1",
    },
  },
  {
    code: "allcounty",
    supplier: "7712369",
    store: "1",
    itemCategory: "Complete-Vehicle",
    title: "Complete Vehicle",
    location: "Sold by: All County Truck Parts Location: Chattanooga TN",
    minimum: 13,
    storeClaims: [
      "All County Truck Parts",
      "1073 Hooker Rd",
      "Chattanooga, TN 37407",
    ],
    yard: {
      source: "heavytruckparts",
      code: "allcounty",
      name: "All County Truck Parts",
      operator: "All County Truck Parts",
      address: "1073 Hooker Rd",
      city: "Chattanooga",
      state: "TN",
      postalCode: "37407",
      phone: "+14232876057",
      email: null,
      lat: 34.989074339465,
      lng: -85.299454995885,
      websiteUrl:
        "https://www.heavytruckparts.net/search.php?fltpc=7712369&store=1",
    },
  },
  {
    code: "crest",
    supplier: "2251343",
    store: "1",
    itemCategory: "Complete-Vehicle",
    title: "Complete Vehicle",
    location: "Sold by: crest truck parts Location: CARTERSVILLE GA",
    minimum: 72,
    storeClaims: [
      "crest truck parts",
      "640 Joe Frank Harris Parkway",
      "CARTERSVILLE, GA 30120",
    ],
    yard: {
      source: "heavytruckparts",
      code: "crest",
      name: "crest truck parts",
      operator: "crest truck parts",
      address: "640 Joe Frank Harris Parkway",
      city: "Cartersville",
      state: "GA",
      postalCode: "30120",
      phone: "+18004242065",
      email: null,
      lat: 34.1597749,
      lng: -84.7884408,
      websiteUrl:
        "https://www.heavytruckparts.net/search.php?fltpc=2251343&store=1",
    },
  },
  {
    code: "american",
    supplier: "3857491",
    store: "1",
    itemCategory: "Vehicle-For-Sale",
    title: "Vehicle For Sale",
    location: "Sold by: American Truck Salvage Location: Phoenix AZ",
    minimum: 1,
    storeClaims: [
      "American Truck Salvage",
      "2850 West Broadway Road",
      "Phoenix, AZ 85041",
    ],
    yard: {
      source: "heavytruckparts",
      code: "american",
      name: "American Truck Salvage",
      operator: "American Truck Salvage",
      address: "2850 West Broadway Road",
      city: "Phoenix",
      state: "AZ",
      postalCode: "85041",
      phone: "+16022682288",
      email: null,
      lat: 33.4067694,
      lng: -112.120089,
      websiteUrl:
        "https://www.heavytruckparts.net/search.php?fltpc=3857491&store=1",
    },
  },
] as const satisfies readonly HtpSupplier[];

export const HTP_ORIGIN = "https://www.heavytruckparts.net";
/** The supplier and store controls every heavytruckparts.net URL carries. */
export type HtpStoreRef = { readonly supplier: string; readonly store: string };
export function htpStoreUrl(s: HtpStoreRef) {
  return `${HTP_ORIGIN}/search.php?fltpc=${s.supplier}&store=${s.store}`;
}
export const HTP_MAX_PAGE = 80;
/**
 * The four-digit model years a slice can ask for. The store form offers
 * 1970-2027, but listings also hold placeholder years: on 2026-12-09 West
 * Side's 1000-1969 slice held five 1900 items, and American's 2028-9999
 * slice held four 9999 items and one 2850 item.
 */
export const HTP_YEAR_FLOOR = 1000;
export const HTP_YEAR_CEILING = 9999;
/** Native make path segment as item URLs spell it, such as "Western-Star-Tr". */
export const HTP_MAKE_SLUG = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;
/**
 * One year slice of a supplier's listing: model years `start` through `end`,
 * optionally narrowed to one native make path segment within a single year.
 */
export type HtpSliceQuery = {
  readonly start: number;
  readonly end: number;
  readonly make: string | null;
};
function pageSuffix(page: number) {
  if (!Number.isSafeInteger(page) || page < 1 || page > HTP_MAX_PAGE)
    throw new Error(
      `HTP page must be an integer from 1 through ${HTP_MAX_PAGE}`,
    );
  return page > 1 ? `&page=${page}` : "";
}
/**
 * A page of the supplier's unsorted listing. Since 2026-12-05 any SortBy
 * control truncates the response after its top pagination, so no census URL
 * carries one.
 */
export function htpListingUrl(s: HtpStoreRef, page: number) {
  return `${HTP_ORIGIN}/search/Any/Any/Complete-Vehicle?fltpc=${s.supplier}&store=${s.store}${pageSuffix(page)}`;
}
/** A page of one unsorted year slice, in the live Next/Last param order. */
export function htpSliceUrl(
  s: HtpStoreRef,
  query: HtpSliceQuery,
  page: number,
) {
  const { start, end, make } = query;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < HTP_YEAR_FLOOR ||
    end > HTP_YEAR_CEILING ||
    start > end
  )
    throw new Error(
      `HTP year slice ${start}-${end} is outside ${HTP_YEAR_FLOOR}-${HTP_YEAR_CEILING}`,
    );
  if (
    make !== null &&
    (start !== end || !HTP_MAKE_SLUG.test(make) || make === "Any")
  )
    throw new Error(
      `HTP make slice needs one year and a native make path segment, not ${JSON.stringify(make)} for ${start}-${end}`,
    );
  return `${HTP_ORIGIN}/search/${make ?? "Any"}/Any/Complete-Vehicle?fltpc=${s.supplier}&store=${s.store}&year_start=${start}&year_end=${end}${pageSuffix(page)}`;
}
/**
 * Whether `url` is exactly this supplier's store page, a listing page or a
 * year slice page. Every client checks this before fetching.
 */
export function htpFamilyTarget(url: string, s: HtpStoreRef) {
  if (url === htpStoreUrl(s)) return true;
  const page = Number(/[?&]page=(\d+)$/.exec(url)?.[1] ?? "1");
  if (!Number.isSafeInteger(page) || page < 1 || page > HTP_MAX_PAGE)
    return false;
  if (url === htpListingUrl(s, page)) return true;
  const slice =
    /^https:\/\/www\.heavytruckparts\.net\/search\/([^/?]+)\/Any\/Complete-Vehicle\?[^#]*&year_start=(\d{4})&year_end=(\d{4})(?:&page=\d+)?$/.exec(
      url,
    );
  if (!slice) return false;
  const [, segment = "", start = "", end = ""] = slice;
  const query = {
    start: Number(start),
    end: Number(end),
    make: segment === "Any" ? null : segment,
  };
  try {
    return url === htpSliceUrl(s, query, page);
  } catch {
    return false;
  }
}
