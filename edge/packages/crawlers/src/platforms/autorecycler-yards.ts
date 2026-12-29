import { Region } from "../engine/public.ts";

export const AUTORECYCLER_LOOKUP_PREFIX = "1348695171700984260__LOOKUP__";
export const AUTORECYCLER_FRESHNESS_WINDOW_MS = 60 * 24 * 60 * 60 * 1_000;
export const ARIO_ORIGIN = "https://ario.autorecycler.io";
export const AUTORECYCLER_BUBBLE_ORIGIN = "https://app.autorecycler.io";

export const BAUGHMANS_SLUG = "baughmans-u-pull-it-york-pa";
export const BAUGHMANS_PHOTO_HOST = "https://baughmansupullit.com/inventory-photos";
export const BAUGHMANS_RECENT_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

export interface ArioLocationOverride {
  readonly address: string;
  readonly lat: number;
  readonly lng: number;
}

export interface ArioNativeFeed {
  readonly source: string;
  readonly clientId: string;
}

export interface ArioCustomerYard {
  readonly slug: string;
  readonly id: string;
  readonly organizationId: string;
  readonly legacyId?: string | null | undefined;
  readonly city: string;
  readonly state: string;
  readonly vinValidation?: "check-digit" | undefined;
  readonly locationOverride?: ArioLocationOverride | undefined;
  readonly nativeFeed?: ArioNativeFeed | undefined;
  readonly minimumInventory?: number | undefined;
}

/**
 * Verified AutoRecycler customers, excluding Ario marketplace mirrors of other chains.
 * Migrated yards retain their legacy organization lookup code to preserve yard identity.
 */
export const ARIO_CUSTOMER_YARDS: readonly ArioCustomerYard[] = [
  {
    slug: "a-a-auto-recycling",
    id: "c7286d24-9f9f-4931-a365-62e30d32ac02",
    organizationId: "8afa12e2-2acf-4f56-8280-b430ff0165da",
    legacyId: "1723480416579x725386772121473500",
    city: "Bradenton",
    state: "FL",
  },
  {
    slug: "auto-parts-u-pull-nc",
    id: "999ad0a2-7238-4fe2-8249-86d8a3d872df",
    organizationId: "2f6823e3-8b15-49e5-9395-306964734078",
    legacyId: "1707334416803x326449347354427400",
    city: "Lincolnton",
    state: "NC",
  },
  {
    slug: "auto-parts-u-pull-shelby-nc",
    id: "e85fbd51-d38e-4303-a67e-1df2139757c5",
    organizationId: "2f6823e3-8b15-49e5-9395-306964734078",
    legacyId: "1734113947567x255782702476457400",
    city: "Shelby",
    state: "NC",
  },
  {
    slug: "ez-pull-n-pay-atlanta",
    id: "d3b531ae-6d1d-4f9f-9a0b-1049d91453d4",
    organizationId: "e83f5b57-8a5e-40cb-9a11-80d627ec8379",
    legacyId: "1716932435477x905965313898837800",
    city: "Atlanta",
    state: "GA",
  },
  {
    slug: "ez-pull-n-pay-birmingham",
    id: "a03821c7-fe2a-4d6c-910e-c8b696d4c120",
    organizationId: "e83f5b57-8a5e-40cb-9a11-80d627ec8379",
    legacyId: "1780608885295x623625493214308200",
    city: "Birmingham",
    state: "AL",
    locationOverride: {
      address: "1849 Ruffner Rd, Birmingham, AL 35210",
      lat: 33.5567534,
      lng: -86.6903392,
    },
  },
  {
    slug: "ez-pull-n-pay-columbus",
    id: "1920e8e5-4130-4601-912c-c6ba3be0bdf1",
    organizationId: "e83f5b57-8a5e-40cb-9a11-80d627ec8379",
    legacyId: "1726602417880x199387504054651780",
    city: "Columbus",
    state: "GA",
  },
  {
    slug: "ez-pull-n-pay-decatur",
    id: "f35fa198-d457-4109-8862-f048d68f1c07",
    organizationId: "e83f5b57-8a5e-40cb-9a11-80d627ec8379",
    legacyId: "1745433028520x989978576556271200",
    city: "Decatur",
    state: "AL",
  },
  {
    slug: "ez-pull-n-pay-montgomery",
    id: "3894e719-eaf3-405d-9951-c5ff006dfe65",
    organizationId: "e83f5b57-8a5e-40cb-9a11-80d627ec8379",
    legacyId: "1716935856751x885196538023069600",
    city: "Montgomery",
    state: "AL",
  },
  {
    slug: "ez-pull-n-pay-stockbridge",
    id: "64fa88ec-6eac-44e0-8734-402b0204b5dd",
    organizationId: "e83f5b57-8a5e-40cb-9a11-80d627ec8379",
    legacyId: "1716935782717x242757159615917020",
    city: "Stockbridge",
    state: "GA",
  },
  {
    slug: "ez-pull-n-pay-warner-robins",
    id: "d37f904e-aadf-44f6-b425-833f5829ad99",
    organizationId: "e83f5b57-8a5e-40cb-9a11-80d627ec8379",
    legacyId: "1716935969945x252386320604966800",
    city: "Warner Robins",
    state: "GA",
  },
  {
    slug: "foss-havelock",
    id: "e224bbf6-8355-467a-b165-414df71af402",
    organizationId: "60d7af5d-5500-439e-a448-4000e687d0b4",
    legacyId: "1729734771767x924341006048041200",
    city: "Havelock",
    state: "NC",
  },
  {
    slug: "foss-jacksonville",
    id: "97bb2d6b-7df2-4fd5-961a-daad33ac3164",
    organizationId: "60d7af5d-5500-439e-a448-4000e687d0b4",
    legacyId: "1729734770456x874069861131576600",
    city: "Jacksonville",
    state: "NC",
  },
  {
    slug: "foss-la-grange",
    id: "cd6cb4b1-a2bf-4df2-856f-35b3db5638bd",
    organizationId: "60d7af5d-5500-439e-a448-4000e687d0b4",
    legacyId: "1729734772623x937910381321392900",
    city: "La Grange",
    state: "NC",
  },
  {
    slug: "foss-recycling",
    id: "1260f9f5-175f-465f-b247-85069a105564",
    organizationId: "60d7af5d-5500-439e-a448-4000e687d0b4",
    legacyId: "1729734773060x748896575440458000",
    city: "Chesapeake",
    state: "VA",
  },
  {
    slug: "foss-wilson",
    id: "dde2d4dd-9a95-4d7b-9252-7c15bacb8e2c",
    organizationId: "60d7af5d-5500-439e-a448-4000e687d0b4",
    legacyId: "1729734771363x364108105935208260",
    city: "Wilson",
    state: "NC",
  },
  {
    slug: "foss-winston-salem",
    id: "8d421ecf-cb0e-4973-a28f-b62abccb00b2",
    organizationId: "60d7af5d-5500-439e-a448-4000e687d0b4",
    legacyId: "1729734770949x413620195323321400",
    city: "Winston-Salem",
    state: "NC",
  },
  {
    slug: "l-and-l-u-pull",
    id: "c77f378d-ba11-45a5-aa2a-2a18994d0f29",
    organizationId: "b037f8c2-6c62-4e97-98e7-a2a8b1a90897",
    legacyId: "1714697915708x632629276791537700",
    city: "Kings Mountain",
    state: "NC",
  },
  {
    slug: "prestige-pull-your-part-houston-tx",
    id: "dc2575c6-bed5-4c26-b1c7-6f9590d9e855",
    organizationId: "33a6feef-eb72-459b-8b57-8dcca4c20f77",
    legacyId: "1675881492565x169963290114654200",
    city: "Houston",
    state: "TX",
  },
  {
    slug: "samson-auto-salvage",
    id: "67aded0f-437f-4b46-9b93-494c2189b58f",
    organizationId: "e3aaf9d1-058a-460f-9ce1-15fcd7308f55",
    legacyId: "1638984482131x412759042204631040",
    city: "Los Angeles",
    state: "CA",
  },
  {
    slug: "santa-maria-recycling-center",
    id: "d5c7a79f-4c34-4915-bfae-c5cdcac40864",
    organizationId: "019ea586-bc6d-4a34-8824-7ed9c0fb1818",
    legacyId: "1668532737669x351011199612092400",
    city: "Santa Maria",
    state: "CA",
  },
  {
    slug: "cfc-recycling",
    vinValidation: "check-digit",
    id: "9e650335-4efb-4664-ba19-b4f22a0f1775",
    organizationId: "6ce46a2f-1870-4a07-9f57-52d64f524c68",
    city: "Dallas",
    state: "TX",
    locationOverride: {
      address: "2716 Dowdy Ferry Rd, Dallas, TX 75217",
      lat: 32.6619785,
      lng: -96.6729032,
    },
  },
  {
    slug: "cash-n-carry-pull-your-part-savannah-ga",
    vinValidation: "check-digit",
    id: "370e9a2c-5ec6-461f-944c-7bcf059ecfa9",
    organizationId: "d4478d4c-51e4-4c12-bdc2-80163276ba87",
    legacyId: null,
    city: "Savannah",
    state: "GA",
  },
  {
    slug: "wilberts-u-pull-it-williamson-ny",
    vinValidation: "check-digit",
    id: "211f79c5-1032-4159-aae2-f21abf6d8d49",
    organizationId: "a5113ec5-851a-40af-8d17-3dc29863c5b4",
    legacyId: null,
    city: "Williamson",
    state: "NY",
  },
  {
    slug: "youngstown-u-pull-it-youngstown-oh",
    vinValidation: "check-digit",
    id: "a74441d5-8fb9-4bde-a762-ccd5b0f62785",
    organizationId: "397a7439-0ce8-43ab-947f-b84f0696d979",
    legacyId: null,
    city: "Youngstown",
    state: "OH",
  },
  {
    slug: "barry-s-u-pull-it-theodore-al",
    vinValidation: "check-digit",
    id: "d08c2971-b885-41d7-a323-b92ddc6aa25d",
    organizationId: "62c30ac3-173e-4b94-860f-361d14edeb3f",
    legacyId: null,
    city: "Theodore",
    state: "AL",
  },
  {
    slug: "roberts-parts-u-pick-moffett-ok",
    vinValidation: "check-digit",
    id: "a3d2b44f-54d5-4d05-93f2-75547f462d91",
    organizationId: "0200ac05-96d8-4733-9754-e2b3d9f907df",
    legacyId: null,
    city: "Moffett",
    state: "OK",
  },
  {
    slug: "parts-you-pull-amite-la",
    vinValidation: "check-digit",
    id: "1d432bd0-a24f-4b80-922a-a26aa5bd82cd",
    organizationId: "574e97df-7106-43ac-8e83-14ce47c8d096",
    legacyId: null,
    city: "Amite",
    state: "LA",
  },
  {
    slug: "wilberts-u-pull-it-elma-ny",
    vinValidation: "check-digit",
    id: "81b46a86-d0de-4acd-ba52-9182b4393e78",
    organizationId: "a5113ec5-851a-40af-8d17-3dc29863c5b4",
    legacyId: null,
    city: "Elma",
    state: "NY",
  },
  {
    slug: "baughmans-u-pull-it-york-pa",
    vinValidation: "check-digit",
    id: "406af702-6e28-43b7-88ca-a82d3e6287ee",
    organizationId: "dc7b46c2-68ed-4f8f-bcc2-9cd86a560fd5",
    legacyId: null,
    city: "York",
    state: "PA",
  },
  {
    slug: "a-1-crashed-cars-south-sioux-city-ne",
    vinValidation: "check-digit",
    id: "04ed1ce5-f1a6-4f90-b9ef-9568c78e5af2",
    organizationId: "9f04fb6e-10bd-4892-b709-8514b6f41f6c",
    legacyId: null,
    city: "South Sioux City",
    state: "NE",
  },
  {
    slug: "wilberts-u-pull-it-bath-ny",
    vinValidation: "check-digit",
    id: "6ee4e7ab-e8dc-4a55-a4c7-cc9d0caa9542",
    organizationId: "a5113ec5-851a-40af-8d17-3dc29863c5b4",
    legacyId: null,
    city: "Bath",
    state: "NY",
  },
  {
    slug: "milliron-auto-parts-mansfield-oh",
    vinValidation: "check-digit",
    id: "5c1156bd-0690-4e5b-89bc-381015aae45a",
    organizationId: "edcaed58-d7e0-4f1d-bf94-1c90b9c12280",
    legacyId: null,
    city: "Mansfield",
    state: "OH",
  },
  {
    slug: "smith-auto-inc-self-serve-pawnee-city-ne",
    vinValidation: "check-digit",
    id: "bae5ae1b-6417-48f2-8e04-342b3e23293a",
    organizationId: "86c977b3-5ef2-4de7-85ea-6d2cf46f1147",
    legacyId: null,
    city: "Pawnee City",
    state: "NE",
  },
  {
    slug: "colorado-auto-and-parts-englewood-co",
    vinValidation: "check-digit",
    id: "a3d5bad0-b580-4578-b0a4-3f33ddfd2b89",
    organizationId: "1e82bb80-912f-4f65-8f65-f2751447ae0e",
    legacyId: null,
    city: "Englewood",
    state: "CO",
    nativeFeed: { source: "crush_xml_seed", clientId: "1004" },
    minimumInventory: 94,
  },
];

export const ARIO_YARD_BY_SLUG: ReadonlyMap<string, ArioCustomerYard> = new Map(
  ARIO_CUSTOMER_YARDS.map((y) => [y.slug, y] as const),
);

/** Preserve migrated identities; native Ario yards use their physical yard UUID. */
export function arioLocationCode(yard: ArioCustomerYard): string {
  return yard.legacyId !== undefined && yard.legacyId !== null
    ? `${AUTORECYCLER_LOOKUP_PREFIX}${yard.legacyId}`
    : `ario:${yard.id}`;
}

export function requiresArioCheckDigit(yard: ArioCustomerYard): boolean {
  return yard.vinValidation === "check-digit";
}

export const ARIO_YARD_BY_CODE: ReadonlyMap<string, ArioCustomerYard> = new Map(
  ARIO_CUSTOMER_YARDS.map((y) => [arioLocationCode(y), y] as const),
);

/**
 * Organizations owned by direct connectors (Pull-A-Part parent, LKQ October 2024 imports,
 * Paul's Auto Yard via hollanderstores, Ryan's Pick-A-Part Detroit via vinplus).
 */
export const DIRECT_PROVIDER_ORGANIZATIONS: ReadonlySet<string> = new Set([
  "1761169592468x394558876247902400", // Pull-A-Part / U-Pull-&-Pay parent org
  "1729734766990x950099823086187300", // LKQ - CHATTANOOGA
  "1729734766093x340198914988167880", // LKQ - NASHVILLE
  "1729734766535x427413633759663500", // LKQ - CHARLOTTE
  "1729734765104x535405133894433660", // LKQ - SAVANNAH
  "1729734768283x592117435094416500", // LKQ - MEMPHIS
  "1729734764662x232536945531569570", // LKQ - GREER
  "1729734764195x109900838604892300", // LKQ - DURHAM
  "1729734763657x870281075279977200", // LKQ - GREENSBORO
  "1729734765576x140464582636548050", // LKQ - FAYETTEVILLE
  "1729734763257x684941304085489500", // Pick Your Part - Greenville
  "1729734767394x763899678894703500", // LKQ - EAST NC
  "1729734767860x176607785988997630", // LKQ - CHARLESTON
  "1761071937027x514174316460297860", // Paul's - South Bend
  "1761071936874x713046217845783900", // Paul's - Fort Wayne
  "1761071937073x771631222664628200", // Paul's - Westville
  "1761071936989x914699093015752600", // Paul's - Merrillville
  "1761069152080x996853889979226500", // Paul's - Lake Station
  "1761071936914x994987077933516800", // Paul's - Elkhart North
  "1761071936799x270770136291979650", // Paul's - DeMotte
  "1761071936758x445900678572385340", // Paul's - Knox
  "1761071936952x676404213301774700", // Paul's - Logansport
  "1757515768480x772759259987457800", // Ryan's Pick-A-Part - Detroit
]);

export function isFreshAutorecyclerDate(dateMs: number, asOf: number): boolean {
  return (
    Number.isFinite(dateMs) && dateMs <= asOf && dateMs >= asOf - AUTORECYCLER_FRESHNESS_WINDOW_MS
  );
}

/**
 * Compare vehicle addition dates across Ario and legacy Bubble feeds.
 * Ario wins ties (>=). Future dates never count as fresh.
 */
export function selectAutorecyclerFeed(
  arioNewestMs: number | null,
  legacyNewestMs: number | null,
  asOf: number,
): "ario" | "legacy" | "stale" {
  const ario =
    arioNewestMs !== null && isFreshAutorecyclerDate(arioNewestMs, asOf) ? arioNewestMs : -Infinity;

  const legacy =
    legacyNewestMs !== null && isFreshAutorecyclerDate(legacyNewestMs, asOf)
      ? legacyNewestMs
      : -Infinity;

  if (ario === -Infinity && legacy === -Infinity) return "stale";

  return ario >= legacy ? "ario" : "legacy";
}

const A1_METALS_ORG = `${AUTORECYCLER_LOOKUP_PREFIX}1672882562847x152496749538181120`;
const JDM_ORG = `${AUTORECYCLER_LOOKUP_PREFIX}1727808874603x499378618447920300`;
const A1_INVENTORY_URL = "https://a1-metals.com/inventory-v2/a1-metals";
const JDM_YARD_URL = `${ARIO_ORIGIN}/yard/jdm-automotive-recycling`;

export function buildArioDetailsUrl(yardSlug: string, inventoryId: string): string {
  return `${ARIO_ORIGIN}/yard/${encodeURIComponent(yardSlug)}?inventory=${encodeURIComponent(inventoryId)}`;
}

export function buildBubbleDetailsUrl(
  orgLookup: string,
  make: string,
  model: string,
): string | null {
  if (orgLookup === A1_METALS_ORG) {
    return `${A1_INVENTORY_URL}?make=${encodeURIComponent(make)}&model=${encodeURIComponent(model)}`;
  }

  return orgLookup === JDM_ORG ? JDM_YARD_URL : null;
}

const REGION_NAME_TO_ABBR: ReadonlyMap<string, string> = new Map([
  ["alabama", "AL"],
  ["alaska", "AK"],
  ["arizona", "AZ"],
  ["arkansas", "AR"],
  ["california", "CA"],
  ["colorado", "CO"],
  ["connecticut", "CT"],
  ["delaware", "DE"],
  ["district of columbia", "DC"],
  ["florida", "FL"],
  ["georgia", "GA"],
  ["hawaii", "HI"],
  ["idaho", "ID"],
  ["illinois", "IL"],
  ["indiana", "IN"],
  ["iowa", "IA"],
  ["kansas", "KS"],
  ["kentucky", "KY"],
  ["louisiana", "LA"],
  ["maine", "ME"],
  ["maryland", "MD"],
  ["massachusetts", "MA"],
  ["michigan", "MI"],
  ["minnesota", "MN"],
  ["mississippi", "MS"],
  ["missouri", "MO"],
  ["montana", "MT"],
  ["nebraska", "NE"],
  ["nevada", "NV"],
  ["new hampshire", "NH"],
  ["new jersey", "NJ"],
  ["new mexico", "NM"],
  ["new york", "NY"],
  ["north carolina", "NC"],
  ["north dakota", "ND"],
  ["ohio", "OH"],
  ["oklahoma", "OK"],
  ["oregon", "OR"],
  ["pennsylvania", "PA"],
  ["rhode island", "RI"],
  ["south carolina", "SC"],
  ["south dakota", "SD"],
  ["tennessee", "TN"],
  ["texas", "TX"],
  ["utah", "UT"],
  ["vermont", "VT"],
  ["virginia", "VA"],
  ["washington", "WA"],
  ["west virginia", "WV"],
  ["wisconsin", "WI"],
  ["wyoming", "WY"],
  ["alberta", "AB"],
  ["british columbia", "BC"],
  ["manitoba", "MB"],
  ["new brunswick", "NB"],
  ["newfoundland and labrador", "NL"],
  ["nova scotia", "NS"],
  ["ontario", "ON"],
  ["prince edward island", "PE"],
  ["quebec", "QC"],
  ["saskatchewan", "SK"],
  ["northwest territories", "NT"],
  ["nunavut", "NU"],
  ["yukon", "YT"],
]);

function toTitleCase(value: string): string {
  return value.toLowerCase().replace(/\b\w/gu, (ch) => ch.toUpperCase());
}

export interface NormalizedRegion {
  readonly state: string;
  readonly stateAbbr: string;
}

export function normalizeAutorecyclerRegion(
  state: string,
  stateAbbr?: string | null,
): NormalizedRegion {
  const rawState = state.trim();
  const rawAbbr = stateAbbr?.trim().toUpperCase() ?? "";

  if (rawState.length === 0 && rawAbbr.length === 0) {
    return { state: "Unknown", stateAbbr: "" };
  }

  if (rawAbbr.length > 0) {
    const known = Region.fromAbbr(rawAbbr);

    return {
      state: known?.name ?? (rawState || rawAbbr),
      stateAbbr: known !== null ? known.abbr : "",
    };
  }

  const byUpper = Region.fromAbbr(rawState.toUpperCase());

  if (byUpper !== null) {
    return { state: byUpper.name, stateAbbr: byUpper.abbr };
  }

  const inferred = REGION_NAME_TO_ABBR.get(rawState.toLowerCase()) ?? "";

  if (inferred.length > 0) {
    const known = Region.fromAbbr(inferred);

    return {
      state: known?.name ?? toTitleCase(rawState),
      stateAbbr: inferred,
    };
  }

  return { state: rawState, stateAbbr: "" };
}
