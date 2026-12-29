import {
  createAlln1StylePageUrlParser,
  createAlln1StylePhotoParser,
  createUrgPaginatedTableSource,
  parseAlln1StyleStock,
  readUrgDecodedAttr,
  urgOptionalText,
} from "../platforms/urg-self-service.ts";

const ORIGIN = "https://alln1kc.com";
const INVENTORY_URL = `${ORIGIN}/inventory/ANY/ANY/?k=1&view=table`;
const YARD_CODE = "MO42";
const MAX_PAGES = 20;
const PHOTO_PATH_RE = /^\/([a-z0-9]+)\/images\/([A-Z0-9-]+)\/([A-Z0-9-]+)_\d+\.jpg$/iu;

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
  closingAnchorReRead: true,
  requireInventoryStatement: true,
  verifySearchForm: true,
  checkBootstrapTableAttrs: true,
  requireFirstCellTh: true,
  requireTwoPaginationNavs: true,
  requirePreviousLink: true,
  strictEntities: true,
  strictRowUniqueness: true,
  pageUrl: (page) => (page === 1 ? INVENTORY_URL : `${INVENTORY_URL}&pagenum=${page}`),
  parsePageNumberFromUrl: createAlln1StylePageUrlParser(ORIGIN, MAX_PAGES),
  setDateTieRecovery: {
    searchUrl: (date) => `${INVENTORY_URL}&search=${date}`,
    maxTieSearches: 3,
  },
  vinValidation: "syntax",
  dateFormat: "ymd",
  quarantinePositions: ["HOLD", "YARD VAN", "REBUILDER"],
  parsePhoto: createAlln1StylePhotoParser(YARD_CODE, PHOTO_PATH_RE),
  parseStock: parseAlln1StyleStock,
  parseRow: (raw) => urgOptionalText(raw),
  detailsUrl: (vin) => `${INVENTORY_URL}&search=${encodeURIComponent(vin)}`,
});
