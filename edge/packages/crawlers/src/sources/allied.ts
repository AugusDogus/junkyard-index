import { YardService, documentedOverride } from "../engine/public.ts";
import { createUrgMakeModelSource } from "../platforms/urg-make-model.ts";
import { decodeHtmlText } from "../platforms/urg-make-model-html.ts";

const ORIGIN = "https://alliedautowrecking.com";

/**
 * Model routes probed on this host to return explicit empty under every
 * spelling, so their badged explicit empties count against the 1% allowance
 * instead of failing the census.
 */
export const ALLIED_UNREACHABLE_MODEL_ROUTES: readonly string[] = [
  "/parts/CHRYSLER/NEW_YORKER_(FWD)/",
  "/parts/PLYMOUTH/PLYMOUTH_PASS./",
  "/parts/SUBARU/SUBARU_PASS./",
];

/**
 * Model routes sent with literal parentheses because the host lists donors
 * only under the literal spelling while other parenthesized routes keep
 * `%28`/`%29` wire encoding.
 */
export const ALLIED_LITERAL_PARENTHESIS_ROUTES: readonly string[] = [
  "/parts/CHEVROLET/BLAZER.JIMMY_(FULL_SIZE)/",
  "/parts/CHEVROLET/SPRINT_(CHEV)/",
  "/parts/GMC/SAFARI_(GMC)/",
  "/parts/ISUZU/ISUZU_PUP_(PICKUP)/",
];

/** Standard donor stock codes; nonstandard stock records are excluded before assessment. */
export const ALLIED_DONOR_STOCK_RE = /^\d{1,2}[A-L]\d{3}$/u;

export const ALLIED_SOURCE = createUrgMakeModelSource({
  source: "allied",
  expectedUrgId: "KK25",
  makesPath: "/parts/",
  minimumBadgeCoverage: 0.95,
  yard: {
    code: "weare",
    name: "Allied Auto Wrecking",
    operator: "Allied Auto Wrecking",
    address: "32 Dustin Tavern Rd",
    city: "Weare",
    state: "NH",
    stateName: "New Hampshire",
    postalCode: "03281",
    lat: 43.027831788738,
    lng: -71.693656846442,
    websiteUrl: `${ORIGIN}/`,
    phone: "603-529-7211",
    email: null,
    service: YardService.resolve("allied", "weare"),
    initialMinimumCount: 835,
  },
  site: {
    baseUrl: ORIGIN,
    platform: "urg-make-model",
    transport: "proxy",
    limits: {
      requestTimeoutMs: documentedOverride(
        45_000,
        "Match legacy 45s per-request timeout for Allied.",
      ),
      spacingMs: documentedOverride(
        2_000,
        "Match legacy 2s per-request pacing on Allied's dedicated URG lane.",
      ),
      maxAttemptsPerPage: documentedOverride(
        7,
        "Cover transient proxy 403 and 5xx deferrals on Allied.",
      ),
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Allied.",
      ),
    },
  },
  extraHeaders: {
    Referer: `${ORIGIN}/parts/`,
    "Sec-Fetch-Site": "same-origin",
  },
  deferrableStatuses: [403, 500, 502, 503, 504],
  ownerPages: [
    {
      key: "home",
      path: "/",
      verify: (_raw, html) => {
        const text = decodeHtmlText(html).replaceAll("’", "'");
        const required = ["Allied Auto Wrecking", "32 Dustin Tavern Rd", "Weare", "03281"];

        return required.every((claim) => text.includes(claim))
          ? null
          : "Official Weare yard identity or address changed on homepage.";
      },
    },
  ],
  arrivalsPage: {
    path: "/latest-arrivals/",
    needsPublishedModels: true,
  },
  documentGuard: {
    strictRootTags: true,
  },
  directory: {
    style: "classic-menu",
    routePrefix: "/parts",
    requireIisContOnModels: true,
    requireMakesMenuContainer: true,
    requireModelMenuId: true,
    allowEmptyModelMenu: true,
    excludePaths: ["/parts/makes"],
    maxMakes: 1_024,
    maxModels: 1_024,
  },
  cards: {
    style: "classic",
    origin: ORIGIN,
    routePrefix: "/parts",
    maxCardsPerPage: 499,
    requireIisContOnModels: true,
    requireCardDeck: true,
    requireCarDetailsParity: true,
    includePartsPathLinks: true,
    allowDuplicateDetailsFields: true,
    imageMode: "classic-card-img-primary",
    dateLabels: ["enter date"],
    extractInquiries: true,
    emptyMarker: "h3-no-results",
    allowEmptyArrivals: true,
    modelBindingMode: "breadcrumb-or-h1",
    arrivalsTitle: "Latest Vehicle Arrivals | Allied Auto Wrecking",
    continuation: {
      origin: ORIGIN,
      checkPartialRangeText: true,
    },
  },
  records: {
    imagePrefix: "https://da8h1v3w8q6n5.cloudfront.net/kk25/images/",
    imageMode: "prefix-any-image",
    imageExtensions: "jpg-jpeg-png-webp",
    stockRule: "alnum-dash-match-tail-required",
    stockFilter: ALLIED_DONOR_STOCK_RE,
    vinCheckDigit: true,
    titleRule: "pratt-model-or-arrival",
    destinationScope: "model-exact",
    checkInquiryAssertion: "pratt",
    allowNativeEmptyModel: "fail-if-badged",
    unreachableModelRoutes: ALLIED_UNREACHABLE_MODEL_ROUTES,
    rewriteAmpersandModelRoutes: true,
    encodeParenthesesInModelRoutes: true,
    literalParenthesisModelRoutes: ALLIED_LITERAL_PARENTHESIS_ROUTES,
  },
});
