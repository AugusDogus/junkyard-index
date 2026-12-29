import { YardService, documentedOverride } from "../engine/public.ts";
import { createUrgMakeModelSource } from "../platforms/urg-make-model.ts";
import { readHtmlAttribute } from "../platforms/urg-make-model-html.ts";

const ORIGIN = "https://northwestautoparts.com";
const MAKES_URL = `${ORIGIN}/parts/makes/`;

export const NORTHWEST_SOURCE = createUrgMakeModelSource({
  source: "northwest",
  expectedUrgId: "AK01",
  makesPath: "/parts/makes/",
  minimumBadgeCoverage: 0.99,
  minimumModelMenuBadgeCoverage: 0.99,
  yard: {
    code: "anchorage",
    name: "Northwest Auto Parts",
    operator: "Northwest Auto Parts",
    address: "5700 Camelot Drive",
    city: "Anchorage",
    state: "AK",
    stateName: "Alaska",
    postalCode: "99504",
    lat: 61.220492673939,
    lng: -149.775910317066,
    websiteUrl: `${ORIGIN}/`,
    phone: "907-333-6531",
    email: null,
    service: YardService.resolve("northwest", "anchorage"),
    initialMinimumCount: 2_229,
  },
  site: {
    baseUrl: ORIGIN,
    platform: "urg-make-model",
    transport: "proxy",
    limits: {
      requestTimeoutMs: documentedOverride(
        20_000,
        "Match legacy 20s per-request timeout for Northwest.",
      ),
      spacingMs: documentedOverride(
        3_500,
        "Match URG 3.5s per-request pacing on Northwest's dedicated URG lane.",
      ),
      maxAttemptsPerPage: documentedOverride(
        7,
        "Cover transient Evomi sticky-proxy 403 and 5xx deferrals on Northwest.",
      ),
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Northwest.",
      ),
    },
  },
  extraHeaders: {
    Referer: `${ORIGIN}/search-inventory/`,
    "Sec-Fetch-Site": "same-origin",
  },
  deferrableStatuses: [403, 500, 502, 503, 504],
  ownerPages: [
    {
      key: "root",
      path: "/search-inventory/",
      verify: (_raw, html) => {
        const hasMakesEntry = [...html.matchAll(/<a\b[^>]*>/giu)].some(
          ([tag]) => URL.parse(readHtmlAttribute(tag, "href") ?? "", ORIGIN)?.href === MAKES_URL,
        );

        return hasMakesEntry ? null : "Native /parts/makes/ directory entry link is missing.";
      },
    },
  ],
  documentGuard: {
    strictRootTags: true,
    expectedIisHomeUrls: ["northwestautoparts.com", ORIGIN, `${ORIGIN}/`],
    requiredTextPatterns: [
      /\bNorthwest Auto Parts\b/u,
      /\b5700 Camelot Drive\b/u,
      /\bAnchorage, AK 99504\b/u,
      /\b907-333-6531\b/u,
    ],
  },
  directory: {
    style: "classic-menu",
    routePrefix: "/parts",
    requireCenterBlockClass: true,
    excludePaths: ["/parts/makes"],
    maxMakes: 64,
    maxModels: 128,
    forbidDonorCardsInDirectory: true,
  },
  cards: {
    style: "classic",
    origin: ORIGIN,
    routePrefix: "/parts",
    maxCardsPerPage: 1_000,
    requireCarDetailsParity: true,
    includePartsPathLinks: true,
    detailsFieldDelimiter: "next-b",
    allowDuplicateDetailsFields: true,
    imageMode: "classic-all-imgs",
    dateLabels: ["enter date"],
    extractInquiries: true,
    emptyMarker: "text-no-results",
    modelBindingMode: "breadcrumb-or-h1",
    continuation: {
      origin: ORIGIN,
      checkPartialRangeText: true,
    },
  },
  records: {
    imagePrefix: "https://da8h1v3w8q6n5.cloudfront.net/ak01/images/",
    imageMode: "prefix-any-image",
    imageExtensions: "jpg-jpeg",
    imageRequiresStockSubdir: true,
    rejectPlaceholderImages: true,
    stockRule: "nullable-unvalidated",
    titleRule: "oem-model-or-arrival",
    destinationScope: "model-exact",
    checkInquiryAssertion: "pratt",
    allowNativeEmptyModel: "confirmed-empty",
  },
});
