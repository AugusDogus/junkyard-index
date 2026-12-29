import {
  createAlln1StylePageUrlParser,
  createAlln1StylePhotoParser,
  createUrgPaginatedTableSource,
  parseAlln1StyleStock,
  readUrgDecodedAttr,
  urgOptionalText,
} from "../platforms/urg-self-service.ts";

const ORIGIN = "https://grandpajohnsautoparts.com";
const INVENTORY_URL = `${ORIGIN}/inventory/ANY/ANY/?k=1&view=table`;
const YARD_CODE = "WI25";
const MAX_PAGES = 20;

const PHOTO_PATH_RE =
  /^\/([a-z0-9]+)\/images\/([A-Z0-9-]+)\/([A-Z0-9-]+)-\d+-[A-Z0-9]+_\d+\.jpg$/iu;

export const GRANDPAJOHNS_SOURCE = createUrgPaginatedTableSource({
  source: "grandpajohns",
  origin: ORIGIN,
  urgId: YARD_CODE,
  facilityScopeMode: "strict-var-block",
  limitsPreset: "urg-uncached-60s",
  pageSize: 500,
  maxPages: MAX_PAGES,
  yard: {
    code: YARD_CODE,
    name: "Grandpa John's Pick & Pull",
    operator: "Grandpa John's Pick & Pull",
    address: "1746 Velp Avenue",
    city: "Green Bay",
    state: "WI",
    postalCode: "54303",
    phone: null,
    email: null,
    lat: 44.552055694176,
    lng: -88.053118559214,
    websiteUrl: `${ORIGIN}/`,
    initialMinimumCount: 212,
  },
  ownerGuard: {
    url: `${ORIGIN}/`,
    verify: (_raw, clean) => {
      const body = clean.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ");

      const descriptions = [...clean.matchAll(/<meta\b[^>]*>/giu)].filter(
        ([tag]) => readUrgDecodedAttr(tag, "name") === "description",
      );

      return (
        body.includes("Grandpa John\u2019s") &&
        body.includes("1746 Velp Avenue") &&
        body.includes("Green Bay, WI 54303") &&
        descriptions.length === 1 &&
        (readUrgDecodedAttr(descriptions[0]?.[0] ?? "", "content")?.includes(
          "you are able to offset the cost of making a repair to your auto by pulling your needed parts in our yard using your tools.",
        ) ??
          false)
      );
    },
    failureDetail: "Grandpa John's physical ownership, address, or self-service statement changed.",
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
  vinValidation: "check-digit",
  dateFormat: "ymd",
  quarantinePositions: ["HOLD", "YARD VAN", "REBUILDER"],
  parsePhoto: createAlln1StylePhotoParser(YARD_CODE, PHOTO_PATH_RE),
  parseStock: parseAlln1StyleStock,
  parseRow: (raw) => urgOptionalText(raw),
  detailsUrl: (vin) => `${INVENTORY_URL}&search=${encodeURIComponent(vin)}`,
});
