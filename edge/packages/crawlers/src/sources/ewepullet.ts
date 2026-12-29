import {
  createUrgPaginatedTableSource,
  decodeUrgHtmlEntities,
  readUrgHtmlAttribute,
} from "../platforms/urg-self-service.ts";

const ORIGIN = "https://ewepullet.com";
const CATALOG = `${ORIGIN}/inventory/ANY/ANY/?k=1`;
const MAX_PAGES = 20;
const PHOTO_HOSTS = new Set(["www.nordstromsauto.com", "legacy.nordstromsauto.com"]);
const PHOTO_PATH_RE = /^\/carphotos\/[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+\.jpe?g$/iu;

function usable(raw: string): string | null {
  const trimmed = raw.trim();

  if (
    trimmed.length === 0 ||
    trimmed.length > 200 ||
    !/[A-Z0-9]/iu.test(trimmed) ||
    /^(?:unknown|other|n\/?a|null|none|undefined|[-?]+)$/iu.test(trimmed)
  ) {
    return null;
  }

  return trimmed;
}

function parseEwepulletPageUrl(rawUrl: string) {
  const url = URL.parse(rawUrl, ORIGIN);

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

  const pageParam = url.searchParams.get("pagenum");

  if (pageParam === null || !/^\d+$/u.test(pageParam)) return null;
  const page = Number(pageParam);

  return page >= 1 && page <= MAX_PAGES ? { page, canonicalUrl: url.href } : null;
}

function parseEwepulletPhoto(cellHtml: string): string | null {
  const candidates: string[] = [];

  for (const [tag] of cellHtml.matchAll(/<a\b[^>]*>/giu)) {
    const href = readUrgHtmlAttribute(tag, "href");

    if (href !== null && href.length > 0) {
      candidates.push(decodeUrgHtmlEntities(href, { strict: false }));
    }
  }

  for (const [tag] of cellHtml.matchAll(/<img\b[^>]*>/giu)) {
    const dataSrc = readUrgHtmlAttribute(tag, "data-src");
    const src = readUrgHtmlAttribute(tag, "src");

    if (dataSrc !== null && dataSrc.length > 0) {
      candidates.push(decodeUrgHtmlEntities(dataSrc, { strict: false }));
    }

    if (src !== null && src.length > 0) {
      candidates.push(decodeUrgHtmlEntities(src, { strict: false }));
    }
  }

  for (const raw of candidates) {
    const url = URL.parse(raw, ORIGIN);

    if (
      url !== null &&
      url.protocol === "https:" &&
      PHOTO_HOSTS.has(url.hostname.toLowerCase()) &&
      url.username.length === 0 &&
      url.password.length === 0 &&
      url.port.length === 0 &&
      url.search.length === 0 &&
      url.hash.length === 0 &&
      PHOTO_PATH_RE.test(url.pathname)
    ) {
      return url.href;
    }
  }

  return null;
}

export const EWEPULLET_SOURCE = createUrgPaginatedTableSource({
  source: "ewepullet",
  origin: ORIGIN,
  urgId: "PP93",
  facilityScopeMode: "all-vars-ci",
  limitsPreset: "default",
  userAgentProfile: "bot",
  realVinConflictPolicy: "quarantine-on-identity-mismatch",
  noCacheHeader: true,
  pageSize: 500,
  maxPages: MAX_PAGES,
  deferOn403: true,
  strictEntities: false,
  detectIntraPageVinConflicts: true,
  sortWithinPage: true,
  includeSourceMake: true,
  includeSourceModel: true,
  maxYearRule: "current-plus-one",
  yard: {
    code: "garretson",
    name: "Nordstrom's Ewe Pullet",
    operator: "Nordstrom's Automotive, Inc.",
    address: "47989 255th St",
    city: "Garretson",
    state: "SD",
    postalCode: "57030",
    phone: "605-594-4192",
    email: "ewepullet@nordstromsauto.com",
    lat: 43.688586,
    lng: -96.622392,
    websiteUrl: `${ORIGIN}/`,
    initialMinimumCount: 359,
  },
  pageUrl: (page) => `${CATALOG}&view=table&pagenum=${page}`,
  parsePageNumberFromUrl: parseEwepulletPageUrl,
  vinValidation: "check-digit",
  dateFormat: "ymd",
  parsePhoto: parseEwepulletPhoto,
  parseStock: usable,
  parseRow: usable,
  detailsUrl: (vin) => `${CATALOG}&search=${encodeURIComponent(vin)}`,
});
