const standard = {
  pathStyle: "parts",
  makesPath: "/parts/makes/",
  ownerPath: "/",
  cookie: "urg_hv=1",
  placeholderStocks: [],
  modelEncoding: "native",
} as const;

// Both stores are active, site-attributed tenants. Their native IDs and qualification
// floors protect the existing physical yards when catalog controls change.
export const URGIIS_TENANTS = {
  lambert: {
    ...standard,
    code: "lambert",
    origin: "https://www.lambertsalvage.com",
    stateName: "Mississippi",
    urgid: "MS06",
    arrivalsPath: "/recent-arrivals/",
    ownerClaims: ["Lambert Auto Salvage", "2412 South Second St.", "38829"],
    pacingMs: 3500,
    requestTimeoutMs: 90000,
    minimumInventory: 2_995,
    photoCodes: ["ms06"],
    yard: {
      source: "urgiis",
      code: "lambert",
      name: "Lambert Auto Salvage",
      operator: "Lambert Auto Salvage",
      address: "2412 South Second St.",
      city: "Booneville",
      state: "MS",
      postalCode: "38829",
      lat: 34.621794097404,
      lng: -88.593528573557,
      phone: "877-728-0409",
      email: null,
      websiteUrl: "https://www.lambertsalvage.com/",
    },
  },
  norbs: {
    ...standard,
    code: "norbs",
    modelEncoding: "literal-ampersand",
    origin: "https://norbsauto.com",
    stateName: "Wisconsin",
    urgid: "EE91",
    arrivalsPath: "/latest-arrivals/",
    ownerClaims: ["Norb's Auto Salvage", "5924 Highway R", "54208"],
    pacingMs: 3500,
    requestTimeoutMs: 90000,
    minimumInventory: 2_954,
    photoCodes: ["ee91"],
    placeholderStocks: ["NOR6", "NOF"],
    yard: {
      source: "urgiis",
      code: "norbs",
      name: "Norb's Auto Salvage",
      operator: "Norb's Auto Salvage",
      address: "5924 Highway R",
      city: "Denmark",
      state: "WI",
      postalCode: "54208",
      lat: 44.355595556606,
      lng: -87.842097213438,
      phone: "920-863-2524",
      email: null,
      websiteUrl: "https://norbsauto.com/",
    },
  },
} as const;

export type UrgiisTenant = (typeof URGIIS_TENANTS)[keyof typeof URGIIS_TENANTS];

/** The qualified IIS backend does not URL-decode model text. Its menu's -and
 * token is broken, raw & enumerates donors, and donor links use and__. Keep
 * checkpoint/menu paths literal and translate only these verified spellings. */
export function urgiisModelRoute(path: string, tenant: UrgiisTenant) {
  if (tenant.modelEncoding !== "literal-ampersand") return { requestPath: path, donorPath: path };
  const parts = path.split("/");
  const model = parts[3];

  if (!model) return { requestPath: path, donorPath: path };
  const withModel = (value: string) => [...parts.slice(0, 3), value, ...parts.slice(4)].join("/");

  return {
    requestPath: withModel(model.replaceAll("_-and_", "_&_")),
    donorPath: withModel(model.replaceAll("_-and_", "_and__")),
  };
}

export function urgiisOwnedUrl(raw: string, tenant: UrgiisTenant) {
  const url = URL.parse(raw, tenant.origin);

  return url &&
    url.origin === tenant.origin &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    !raw.includes("\\")
    ? url
    : null;
}
