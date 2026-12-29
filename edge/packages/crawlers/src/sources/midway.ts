import {
  createUrgMultiYardMakeSource,
  hasUrgClass,
  readUrgHtmlAttribute,
  type UrgMultiYardMakeYardSpec,
} from "../platforms/urg-self-service.ts";

const ORIGIN = "https://midwayupull.com";
const PHOTO_PATH_RE = /^\/(?:mo06|oo95)\/images\/[^/]+\/[^/]+\.jpe?g$/iu;
const PLACEHOLDER_PATH_RE = /(?:placeholder|no[-_ ]?(?:image|photo)|coming[-_ ]?soon|logo)/iu;

const encodeMidwayMake = (make: string): string => make.replace(" ", "_").replace("/", ".");

const broadUrl = (code: string): string => `${ORIGIN}/inventory/ANY/ANY/?k=1&id=${code}&view=table`;

const makeUrl = (code: string, make: string): string =>
  `${ORIGIN}/inventory/${encodeURIComponent(encodeMidwayMake(make))}/ANY/?k=1&id=${code}&view=table`;

function isMissingDescription(value: string): boolean {
  return (
    /^(?:|other|unknown|none|null|na|0+)$/u.test(value.toLowerCase().replace(/[\s/_.-]+/gu, "")) ||
    !/[A-Z0-9]/iu.test(value)
  );
}

function parseMidwayStock(raw: string): string | null {
  const stock = raw.trim();

  return /^(?!0+$)[A-Z0-9][A-Z0-9-]{1,39}$/iu.test(stock) && !isMissingDescription(stock)
    ? stock
    : null;
}

function parseMidwayRow(raw: string): string | null {
  return /^(?!0$)[A-Z0-9][A-Z0-9 -]{0,39}$/iu.test(raw) && !isMissingDescription(raw) ? raw : null;
}

function parseMidwayPhoto(cellHtml: string): string | null {
  for (const [tag] of cellHtml.matchAll(/<img\b[^>]*>/giu)) {
    if (!hasUrgClass(tag, "main-vehicle-img")) continue;
    const raw = readUrgHtmlAttribute(tag, "src");
    const url = raw !== null ? URL.parse(raw) : null;

    if (
      url !== null &&
      url.protocol === "https:" &&
      url.host === "da8h1v3w8q6n5.cloudfront.net" &&
      url.username.length === 0 &&
      url.password.length === 0 &&
      url.search.length === 0 &&
      url.hash.length === 0 &&
      !PLACEHOLDER_PATH_RE.test(url.pathname) &&
      PHOTO_PATH_RE.test(url.pathname)
    ) {
      return url.href;
    }
  }

  return null;
}

const YARDS: readonly UrgMultiYardMakeYardSpec[] = [
  {
    code: "MO38",
    selectorLabel: "Muncie U-Pull",
    name: "Midway U Pull - Muncie",
    operator: "Midway U Pull",
    address: "6345 Kansas Ave",
    city: "Kansas City",
    state: "KS",
    postalCode: "66111",
    phone: "913-287-6185",
    email: null,
    lat: 39.08731,
    lng: -94.72634,
    websiteUrl: broadUrl("MO38"),
    initialMinimumCount: 120,
  },
  {
    code: "MO09",
    selectorLabel: "Liberty U-Pull",
    name: "Midway U Pull - Liberty",
    operator: "Midway U Pull",
    address: "1101 Old State Hwy 210",
    city: "Liberty",
    state: "MO",
    postalCode: "64068",
    phone: "816-781-4886",
    email: null,
    lat: 39.19796,
    lng: -94.40057,
    websiteUrl: broadUrl("MO09"),
    initialMinimumCount: 135,
  },
  {
    code: "OO95",
    selectorLabel: "Tulsa U-Pull",
    name: "Midway U Pull - Tulsa",
    operator: "Midway U Pull",
    address: "13802 E Apache St",
    city: "Tulsa",
    state: "OK",
    postalCode: "74116",
    phone: "918-234-4444",
    email: null,
    lat: 36.191506616229,
    lng: -95.823681530963,
    websiteUrl: broadUrl("OO95"),
    initialMinimumCount: 354,
  },
];

export const MIDWAY_SOURCE = createUrgMultiYardMakeSource({
  source: "midway",
  origin: ORIGIN,
  yards: YARDS,
  limitsPreset: "urg-3500ms",
  hardRowCap: 500,
  makeControlPattern: /^[A-Z0-9 /-]{1,50}$/u,
  encodeMakePath: encodeMidwayMake,
  yardBroadUrl: broadUrl,
  yardMakeUrl: makeUrl,
  ownerGuard: {
    url: `${ORIGIN}/`,
    verify: (_raw, clean) => {
      const text = clean.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ");

      return (
        text.includes("Providing Fresh Inventory at a Fair Price") &&
        text.includes("Self-Serve Locations") &&
        YARDS.every((y) =>
          [y.name, y.address, y.city, y.postalCode, y.phone ?? ""].every((v) => text.includes(v)),
        )
      );
    },
    failureDetail: "Midway native self-service yard identity changed or is incomplete.",
  },
  parsePhoto: parseMidwayPhoto,
  parseStock: parseMidwayStock,
  parseRow: parseMidwayRow,
  isMissingDescription,
});
