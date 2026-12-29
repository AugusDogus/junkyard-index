import { YardService, documentedOverride } from "../engine/public.ts";
import { createUrgMakeModelSource } from "../platforms/urg-make-model.ts";
import { decodeHtmlText } from "../platforms/urg-make-model-html.ts";

const ORIGIN = "https://aplusauto.parts";

export const APLUS_SOURCE = createUrgMakeModelSource({
  source: "aplus",
  expectedUrgId: "QQ91",
  makesPath: "/parts/makes/",
  minimumBadgeCoverage: 0.95,
  yard: {
    code: "nicholasville",
    name: "A Plus Auto LLC",
    operator: "A Plus Auto LLC",
    address: "2125 Catnip Hill Rd",
    city: "Nicholasville",
    state: "KY",
    stateName: "Kentucky",
    postalCode: "40356",
    lat: 37.9340629,
    lng: -84.559118,
    websiteUrl: `${ORIGIN}/`,
    phone: "859-710-6294",
    email: null,
    service: YardService.resolve("aplus", "nicholasville"),
    initialMinimumCount: 407,
  },
  site: {
    baseUrl: ORIGIN,
    platform: "urg-make-model",
    transport: "http",
    limits: {
      requestTimeoutMs: documentedOverride(
        40_000,
        "URG model pages generate per request on slow backend; legacy deadline is 40s.",
      ),
      spacingMs: documentedOverride(
        3_700,
        "Preserve A Plus conservative 3.7s per-request pacing on slow per-request URG backend.",
      ),
      maxAttemptsPerPage: documentedOverride(
        7,
        "Cover transient 5-minute 5xx/network deferrals on A Plus URG origin.",
      ),
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for A Plus.",
      ),
    },
  },
  deferrableStatuses: [500, 502, 503, 504],
  ownerPages: [
    {
      key: "home",
      path: "/",
      verify: (_raw, html) =>
        decodeHtmlText(html).includes("Nicholasville, KY 40356")
          ? null
          : "Official Nicholasville physical address changed on homepage.",
    },
  ],
  arrivalsPage: { path: "/latest-arrivals/" },
  documentGuard: {
    requiredText: ["2125 Catnip Hill Rd"],
    requiredTextPatterns: [/A Plus Auto LLC/iu],
    requiredPhoneDigits: ["8597106294", "8594213043"],
    phoneTelHrefOnly: true,
    stripLeadingUsOneOnPhone: true,
  },
  directory: {
    style: "classic-menu",
    routePrefix: "/parts",
    requireIisCont: true,
    requireMakesMenuContainer: true,
    requireCenterBlockClass: true,
    excludePaths: ["/parts/makes"],
    maxMakes: 64,
    maxModels: 128,
  },
  cards: {
    style: "classic",
    origin: ORIGIN,
    routePrefix: "/parts",
    maxCardsPerPage: 1_000,
    requireIisContOnModels: true,
    requireCardDeck: true,
    allowDuplicateDetailsFields: true,
    imageMode: "classic-card-img-primary",
    dateLabels: ["enter date"],
    extractInquiries: true,
    emptyMarker: "h3-no-results",
    emptyHeadingTag: "h1",
    emptyHeadingSuffix: " Parts",
    requireAwaitingPartoutBanner: true,
    arrivalsTitle: "Latest Arrivals | A Plus Auto LLC",
    continuation: { origin: ORIGIN },
  },
  records: {
    imagePrefix: "https://da8h1v3w8q6n5.cloudfront.net/qq91/images/",
    imageMode: "prefix-stock-numbered",
    imageExtensions: "jpg-jpeg-png-webp",
    stockRule: "alnum-dash-match-tail-optional",
    titleRule: "prefix-or-alias-route",
    destinationScope: "model-exact",
    checkInquiryAssertion: "classic",
    allowNativeEmptyModel: "confirmed-empty",
  },
});
