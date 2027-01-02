import { YardService, documentedOverride } from "../engine/public.ts";
import { createUrgMakeModelSource } from "../platforms/urg-make-model.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://aviationauto.com";
const MAKES_URL = `${ORIGIN}/used-parts/makes/`;

export const AVIATION_SOURCE = createUrgMakeModelSource({
  source: "aviation",
  expectedUrgId: "AZ30",
  makesPath: "/used-parts/makes/",
  minimumBadgeCoverage: 0.95,
  yard: {
    code: "tucson",
    name: "Aviation Auto Salvage",
    operator: "Aviation Auto Salvage",
    address: "5231 East Drexel",
    city: "Tucson",
    state: "AZ",
    stateName: "Arizona",
    postalCode: "85706",
    lat: 32.14894,
    lng: -110.88075,
    websiteUrl: `${ORIGIN}/`,
    phone: "520-574-1700",
    email: "doug@aviationauto.com",
    mapUrl:
      "https://maps.google.com/maps?q=Aviation+Auto+Salvage+Recycle+5231+E+Drexel+Rd,+Tucson,+AZ+85706",
    service: YardService.resolve("aviation", "tucson"),
    initialMinimumCount: 775,
  },
  site: {
    baseUrl: ORIGIN,
    platform: "urg-make-model",
    sharedOriginGroup: "urg:aws",
    transport: "proxy",
    limits: {
      spacingMs: documentedOverride(
        3_500,
        "Match URG 3.5s per-request pacing on the shared urg:aws ALB lane.",
      ),
      maxAttemptsPerPage: documentedOverride(
        7,
        "Cover transient 5-minute 403/5xx/socket deferrals on shared urg:aws lane.",
      ),
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Aviation.",
      ),
    },
  },
  extraHeaders: {
    Referer: `${ORIGIN}/`,
    "Sec-Fetch-Site": "same-origin",
  },
  deferrableStatuses: [403, ...TRANSIENT_ORIGIN_STATUSES],
  ownerPages: [
    {
      key: "contact",
      path: "/contact/",
      contactFields: ["address", "postalCode", "phone", "mapUrl"],
    },
  ],
  arrivalsPage: {
    path: "/",
    verifyRaw: (raw) =>
      raw.includes(`"makesBrowseUrl":"${MAKES_URL}#aps-search-by-makes"`)
        ? null
        : "Configured makesBrowseUrl on homepage changed.",
  },
  documentGuard: {
    requiredTextPatterns: [/Aviation Auto/iu],
  },
  directory: {
    style: "premium-links",
    routePrefix: "/used-parts",
    requireApsPartsMain: true,
    allowTrailingSlash: false,
    requireAbsoluteHref: true,
    maxMakes: 64,
    maxModels: 128,
  },
  cards: {
    style: "premium",
    origin: ORIGIN,
    routePrefix: "/used-parts",
    maxCardsPerPage: 1_000,
    requireApsPartsMainOnModels: true,
    imageMode: "premium-img-src-only",
    emptyMarker: "aps-no-results-message",
    requireAwaitingPartoutBanner: true,
    modelBindingMode: "strict-breadcrumb",
    arrivalsRegionClass: "aps-latest-arrivals",
    arrivalsRequiredText: "Latest Arrivals",
    arrivalsAllowNoResultsParagraph: true,
    continuation: { origin: ORIGIN, exemptGalleryCarousel: true },
  },
  records: {
    maxEmptyModelBadge: 1,
    imagePrefix: "https://da8h1v3w8q6n5.cloudfront.net/az30/images/",
    imageMode: "prefix-stock-numbered",
    imageExtensions: "jpg-jpeg-png-webp",
    stockRule: "alnum-dash-match-tail-required",
    titleRule: "prefix-or-same",
    destinationScope: "any-route-prefix",
  },
});
