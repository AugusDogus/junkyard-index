import { YardService, documentedOverride } from "../engine/public.ts";
import { createUrgMakeModelSource } from "../platforms/urg-make-model.ts";

const ORIGIN = "https://caltonautoparts.com";

/**
 * Published model routes that return native empty on Calton (`badge: 1`, no cards),
 * bounded by the shared 1% unreachable-model allowance while every other badged
 * empty model fails closed.
 */
export const CALTON_UNREACHABLE_MODEL_ROUTES: readonly string[] = [
  "/parts/CHEVROLET/CHEVROLET_PASS.",
];

export const CALTON_SOURCE = createUrgMakeModelSource({
  source: "calton",
  expectedUrgId: "MM28",
  makesPath: "/parts/",
  minimumBadgeCoverage: 0.99,
  minimumModelMenuBadgeCoverage: 0.99,
  yard: {
    code: "elkridge",
    name: "Calton Auto Parts Recyclers",
    operator: "Calton Auto Parts Recyclers",
    address: "7491 Washington Blvd",
    city: "Elkridge",
    state: "MD",
    stateName: "Maryland",
    postalCode: "21075",
    lat: 39.1794853,
    lng: -76.7697906,
    websiteUrl: `${ORIGIN}/`,
    phone: "410-799-1320",
    email: null,
    service: YardService.resolve("calton", "elkridge"),
    initialMinimumCount: 4_183,
  },
  site: {
    baseUrl: ORIGIN,
    platform: "urg-make-model",
    sharedOriginGroup: "urg:aws",
    transport: "proxy",
    deferDelayMsByStatus: { 403: 10 * 60 * 1_000 },
    limits: {
      spacingMs: documentedOverride(
        3_500,
        "Match URG 3.5s per-request pacing on the shared urg:aws ALB lane.",
      ),
      maxAttemptsPerPage: documentedOverride(
        7,
        "Cover mid-crawl 403 and 5xx deferrals on the shared urg:aws lane.",
      ),
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Calton.",
      ),
    },
  },
  extraHeaders: {
    Referer: `${ORIGIN}/`,
    "Sec-Fetch-Site": "same-origin",
  },
  deferrableStatuses: [403, 500, 502, 503, 504],
  arrivalsPage: { path: "/" },
  contactFields: ["address", "postalCode"],
  documentGuard: {
    strictRootTags: true,
    requireMatchingCanonical: true,
    requiredText: ["Calton Auto Parts Recyclers"],
  },
  directory: {
    style: "premium-links",
    routePrefix: "/parts",
    requireMakesMenuContainer: true,
    requireModelMenuId: true,
    allowTrailingSlash: false,
    maxMakes: 256,
    maxModels: 1_000,
    forbidDonorCardsInDirectory: true,
  },
  cards: {
    style: "premium",
    origin: ORIGIN,
    routePrefix: "/parts",
    maxCardsPerPage: 1_000,
    requireIisContOnModels: true,
    requireCarDetailsParity: true,
    requireCardLinkParity: true,
    includePartsButtonDestination: true,
    imageMode: "premium-all-imgs-src",
    emptyMarker: "aps-no-results-message",
    arrivalsRegionClass: "aps-latest-arrivals",
    arrivalsFallbackRegionClass: "aps-la-grid",
    arrivalsAllowNoResultsParagraph: true,
    continuation: {
      origin: ORIGIN,
      exemptGalleryCarousel: true,
      exemptElementorSlides: true,
    },
  },
  records: {
    imagePrefix: "https://da8h1v3w8q6n5.cloudfront.net/mm28/images/",
    imageMode: "prefix-any-image",
    imageExtensions: "jpg-jpeg-png-webp",
    stockRule: "nonempty-allow-missing-stock-match-tail-and-card-id",
    titleRule: "oem-model-or-arrival",
    destinationScope: "model-exact",
    allowNativeEmptyModel: "confirmed-empty",
    unreachableModelRoutes: CALTON_UNREACHABLE_MODEL_ROUTES,
    allowAmpersandDonorParentAlias: true,
  },
});
