import {
  createUrgPaginatedTableSource,
  hasUrgClass,
  readUrgDecodedAttr,
  urgOptionalText,
  urgStripCacheBust,
} from "../platforms/urg-self-service.ts";

const ORIGIN = "https://alln1kc.com";
const INVENTORY_URL = `${ORIGIN}/inventory/ANY/ANY/?k=1&view=table`;
const YARD_CODE = "MO42";
const MAX_PAGES = 20;
const PHOTO_PATH_RE = /^\/([a-z0-9]+)\/images\/([A-Z0-9-]+)\/([A-Z0-9-]+)_\d+\.jpg$/iu;

function parseStock(raw: string): string | null {
  const value = urgOptionalText(raw);

  return value !== null && /^[A-Z0-9][A-Z0-9-]{1,39}$/iu.test(value) ? value : null;
}

function parseAlln1PageUrl(rawUrl: string, nonce: string | null) {
  const url = URL.parse(rawUrl);

  if (
    url === null ||
    url.origin !== ORIGIN ||
    url.pathname !== "/inventory/ANY/ANY/" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.hash.length > 0
  ) {
    return null;
  }

  const keys = nonce === null ? ["k", "view", "pagenum"] : ["k", "view", "cb", "pagenum"];
  const entries = [...url.searchParams.entries()];

  if (
    entries.some(([k]) => !keys.includes(k)) ||
    keys.some(
      (k) =>
        url.searchParams.getAll(k).length !== (k === "pagenum" && !url.searchParams.has(k) ? 0 : 1),
    ) ||
    url.searchParams.get("k") !== "1" ||
    url.searchParams.get("view") !== "table" ||
    (nonce !== null && url.searchParams.get("cb") !== nonce)
  ) {
    return null;
  }

  const rawPage = url.searchParams.get("pagenum") ?? "1";

  if (!/^[1-9]\d*$/u.test(rawPage)) return null;
  const page = Number(rawPage);

  return page <= MAX_PAGES
    ? { page, canonicalUrl: nonce === null ? url.href : urgStripCacheBust(url.href) }
    : null;
}

function parseAlln1Photo(cellHtml: string, stock: string): string | null {
  try {
    const images = [...cellHtml.matchAll(/<img\b[^>]*>/giu)].filter(([tag]) =>
      hasUrgClass(tag, "main-vehicle-img"),
    );

    const links = [...cellHtml.matchAll(/<a\b[^>]*>/giu)];

    if (images.length !== 1 || links.length !== 1) return null;
    const src = readUrgDecodedAttr(images[0]?.[0] ?? "", "src");
    const href = readUrgDecodedAttr(links[0]?.[0] ?? "", "href");
    const url = src !== null ? URL.parse(src) : null;

    if (
      url === null ||
      src !== href ||
      url.protocol !== "https:" ||
      url.hostname !== "da8h1v3w8q6n5.cloudfront.net" ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.port.length > 0 ||
      url.search.length > 0 ||
      url.hash.length > 0 ||
      parseStock(stock) === null
    ) {
      return null;
    }

    const match = PHOTO_PATH_RE.exec(url.pathname);

    return match !== null &&
      match[1]?.toLowerCase() === YARD_CODE.toLowerCase() &&
      match[2] === stock &&
      match[3] === stock
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export const ALLN1_SOURCE = createUrgPaginatedTableSource({
  source: "alln1",
  origin: ORIGIN,
  urgId: YARD_CODE,
  facilityScopeMode: "strict-var-block",
  limitsPreset: "urg-uncached-60s",
  pageSize: 500,
  maxPages: MAX_PAGES,
  yard: {
    code: YARD_CODE,
    name: "All-N-1 U Pull & Metals Recycling",
    operator: "All-N-1 Auto Parts",
    address: "2408 Blue Ridge Blvd",
    city: "Kansas City",
    state: "MO",
    postalCode: "64129",
    phone: "816-252-3930",
    email: null,
    lat: 39.07918,
    lng: -94.471004,
    websiteUrl: INVENTORY_URL,
    initialMinimumCount: 364,
  },
  ownerGuard: {
    url: `${ORIGIN}/`,
    verify: (_raw, clean) => {
      const body = clean.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ");

      const descriptions = [...clean.matchAll(/<meta\b[^>]*>/giu)].filter(
        ([tag]) => readUrgDecodedAttr(tag, "name") === "description",
      );

      return (
        body.includes("2408 Blue Ridge Blvd") &&
        body.includes("Kansas City, MO 64129") &&
        body.replace(/\D/gu, "").includes("8162523930") &&
        descriptions.length === 1 &&
        (readUrgDecodedAttr(descriptions[0]?.[0] ?? "", "content")?.includes(
          "self-service junkyard in Kansas City, MO",
        ) ??
          false)
      );
    },
    failureDetail: "All-N-1 physical ownership, address, phone, or self-service statement changed.",
  },
  cacheBust: true,
  requireInventoryStatement: true,
  verifySearchForm: true,
  checkBootstrapTableAttrs: true,
  requireFirstCellTh: true,
  requireTwoPaginationNavs: true,
  requirePreviousLink: true,
  strictEntities: true,
  pageUrl: (page) => (page === 1 ? INVENTORY_URL : `${INVENTORY_URL}&pagenum=${page}`),
  parsePageNumberFromUrl: parseAlln1PageUrl,
  setDateTieRecovery: {
    searchUrl: (date) => `${INVENTORY_URL}&search=${date}`,
    maxTieSearches: 3,
  },
  vinValidation: "syntax",
  dateFormat: "ymd",
  quarantinePositions: ["HOLD", "YARD VAN", "REBUILDER"],
  parsePhoto: parseAlln1Photo,
  parseStock,
  parseRow: (raw) => urgOptionalText(raw),
  detailsUrl: (vin) => `${INVENTORY_URL}&search=${encodeURIComponent(vin)}`,
});
