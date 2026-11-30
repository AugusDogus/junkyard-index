export const BIGTRUCKPAGE_ORIGIN = "https://bigtruckpage.com";
export const BIGTRUCKPAGE_SELLER_PATH = "/sellers/misiuk-motors-llc";
export const BIGTRUCKPAGE_CATALOG_PATH = BIGTRUCKPAGE_SELLER_PATH + "/dismantling-trucks";
export const BIGTRUCKPAGE_CATALOG = BIGTRUCKPAGE_ORIGIN + BIGTRUCKPAGE_CATALOG_PATH;

export const bigtruckpageCatalogUrl = (page: number) =>
  page === 1 ? BIGTRUCKPAGE_CATALOG : `${BIGTRUCKPAGE_CATALOG}?page=${page}`;

// Native seller and donor pages establish the physical address and phone.
// The saved exact-name/address/phone Google Maps result supplies this point.
export const BIGTRUCKPAGE_YARD = {
  source: "bigtruckpage",
  code: "misiuk-motors-llc",
  name: "Misiuk Motors LLC",
  operator: "Misiuk Motors LLC",
  address: "101 E Monticello ST",
  city: "Strafford",
  state: "MO",
  postalCode: "65757",
  phone: "5037805340",
  email: null,
  lat: 37.2761689,
  lng: -93.1189117,
  websiteUrl: BIGTRUCKPAGE_ORIGIN + BIGTRUCKPAGE_SELLER_PATH,
} as const;
