import {
  createUrgMultiYardTableSource,
  readUrgDecodedAttr,
  type UrgYardSpec,
} from "../platforms/urg-self-service.ts";

const ORIGIN = "https://go2upullit.com";
const INVENTORY_PATH = "/inventory/ANY/ANY/";
const MAX_PAGES_PER_YARD = 50;

const yardPageUrl = (yardCode: string, page: number): string =>
  `${ORIGIN}${INVENTORY_PATH}?k=1&id=${yardCode}&view=table&pagenum=${page}`;

function parseUpullitwaPageUrl(rawUrl: string, yardCode: string) {
  const url = URL.parse(rawUrl, ORIGIN);

  if (
    url === null ||
    url.origin !== ORIGIN ||
    url.pathname !== INVENTORY_PATH ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.hash.length > 0
  ) {
    return null;
  }

  const params = url.searchParams;
  const rawPage = params.get("pagenum") ?? "";

  if (
    params.get("id") !== yardCode ||
    params.get("k") !== "1" ||
    params.get("view") !== "table" ||
    [...params.keys()].some((k) => !["id", "k", "view", "pagenum"].includes(k)) ||
    [...params.keys()].some((k) => params.getAll(k).length !== 1) ||
    !/^[1-9]\d*$/u.test(rawPage)
  ) {
    return null;
  }

  const page = Number(rawPage);

  return page < MAX_PAGES_PER_YARD ? { page, canonicalUrl: url.href } : null;
}

function isPlaceholderImage(url: URL): boolean {
  let pathname: string;

  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return true;
  }

  return [url.href, pathname, ...url.searchParams.values()].some((v) =>
    /placeholder|no[-_+ ]?image/iu.test(v),
  );
}

function parseUpullitwaPhoto(cellHtml: string, baseUrl: string): string | null {
  const imgTag = /<img\b[^>]*>/iu.exec(cellHtml)?.[0];
  const src = imgTag !== undefined ? readUrgDecodedAttr(imgTag, "src") : null;
  const url = src !== null && src.trim().length > 0 ? URL.parse(src.trim(), baseUrl) : null;

  return url !== null &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    url.username.length === 0 &&
    url.password.length === 0 &&
    !isPlaceholderImage(url)
    ? url.href
    : null;
}

const YARDS: readonly UrgYardSpec[] = [
  {
    code: "JJ65",
    name: "U-Pull-It Auto Parts - Pasco",
    operator: "U-Pull-It Auto Parts",
    address: "802 S Oregon Ave.",
    city: "Pasco",
    state: "WA",
    postalCode: "99301",
    phone: "509-792-1452",
    email: null,
    lat: 46.2260409,
    lng: -119.0768228,
    websiteUrl: `${ORIGIN}/`,
    initialMinimumCount: 500,
  },
  {
    code: "UU43",
    name: "U-Pull-It Auto Parts - Yakima",
    operator: "U-Pull-It Auto Parts",
    address: "14 E Washington Ave.",
    city: "Yakima",
    state: "WA",
    postalCode: "98903",
    phone: "509-895-7655",
    email: null,
    lat: 46.5700594,
    lng: -120.4894576,
    websiteUrl: `${ORIGIN}/`,
    initialMinimumCount: 500,
  },
  {
    code: "UU44",
    name: "U-Pull-It Auto Parts - Kennewick",
    operator: "U-Pull-It Auto Parts",
    address: "34508 S Piert Rd",
    city: "Kennewick",
    state: "WA",
    postalCode: "99337",
    phone: "509-240-9170",
    email: null,
    lat: 46.1594402,
    lng: -119.0136698,
    websiteUrl: `${ORIGIN}/`,
    initialMinimumCount: 500,
  },
];

export const UPULLITWA_SOURCE = createUrgMultiYardTableSource({
  source: "upullitwa",
  origin: ORIGIN,
  yards: YARDS,
  requiredFacilityUrgIds: ["JJ65", "UU44", "UU43"],
  limitsPreset: "default",
  maxRowsPerPage: 1_000,
  maxPagesPerYard: MAX_PAGES_PER_YARD,
  directoryUrl: yardPageUrl("ANY", 1),
  yardPageUrl,
  yardIdPattern: /^[A-Z0-9]{2,16}$/u,
  parsePageFromUrl: parseUpullitwaPageUrl,
  parsePhoto: parseUpullitwaPhoto,
  detailsUrl: (yardCode, vin) =>
    `${ORIGIN}${INVENTORY_PATH}?k=1&id=${yardCode}&view=table&search=${encodeURIComponent(vin)}`,
  minYear: 1900,
});
