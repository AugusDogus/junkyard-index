import { YardService, documentedOverride } from "../engine/public.ts";
import { createUrgMakeModelSource } from "../platforms/urg-make-model.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://www.chazsauto.com";
const CHAZ_DEFER_SCHEDULE_MS = [300_000, 600_000, 1_200_000, 600_000] as const;

export const CHAZ_SOURCE = createUrgMakeModelSource({
  source: "chaz",
  expectedUrgId: "MD08",
  makesPath: "/parts/makes/",
  minimumBadgeCoverage: 0.92,
  yard: {
    code: "taneytown",
    name: "Chaz's Used Auto Parts & Towing",
    operator: "Chaz's Used Auto Parts & Towing",
    address: "6035 Taneytown Pike",
    city: "Taneytown",
    state: "MD",
    stateName: "Maryland",
    postalCode: "21787",
    lat: 39.6747856,
    lng: -77.2116775,
    websiteUrl: `${ORIGIN}/`,
    phone: "410-876-7815",
    email: null,
    mapUrl: "39.67478600000002,-77.37132208490155",
    service: YardService.resolve("chaz", "taneytown"),
    initialMinimumCount: 354,
  },
  site: {
    baseUrl: ORIGIN,
    platform: "urg-make-model",
    transport: "proxy",
    limits: {
      spacingMs: documentedOverride(
        3_500,
        "Preserve Chaz conservative 3.5s per-request pacing on LiteSpeed origin.",
      ),
      maxAttemptsPerPage: documentedOverride(
        7,
        "Preserve chunk wall-budget retry headroom alongside Chaz progressive 5m/10m/20m/10m (45m total) deferrals.",
      ),
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Chaz.",
      ),
    },
  },
  extraHeaders: {
    Referer: `${ORIGIN}/`,
    "Sec-Fetch-Site": "same-origin",
  },
  deferrableStatuses: [403, ...TRANSIENT_ORIGIN_STATUSES],
  deferBackoffMs: CHAZ_DEFER_SCHEDULE_MS,
  deferOpeningPage: true,
  ownerPages: [
    {
      key: "contact",
      path: "/contact/",
      contactFields: ["address", "postalCode", "phone", "mapUrl"],
    },
  ],
  arrivalsPage: { path: "/recent-arrivals/" },
  documentGuard: {
    requiredTextPatterns: [/Chaz's Used Auto Parts/iu],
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
    allowDuplicateDetailsFields: false,
    imageMode: "classic-card-img-primary",
    dateLabels: ["enter date"],
    extractInquiries: true,
    emptyMarker: "h3-no-results",
    emptyHeadingTag: "h2",
    allowAmpersandEmptyHeadingVariant: true,
    requireAwaitingPartoutBanner: true,
    arrivalsTitle: "Recent Arrivals - Chaz's Used Auto Parts & Towing",
    continuation: { origin: ORIGIN },
  },
  records: {
    imagePrefix: "https://da8h1v3w8q6n5.cloudfront.net/md08/images/",
    imageMode: "prefix-stock-numbered",
    imageExtensions: "jpg-jpeg-png-webp",
    stockRule: "optional-match-tail-if-present",
    titleRule: "prefix-or-same",
    destinationScope: "model-exact",
    checkInquiryAssertion: "classic",
  },
});
