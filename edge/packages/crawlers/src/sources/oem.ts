import { YardService, documentedOverride } from "../engine/public.ts";
import { createUrgMakeModelSource } from "../platforms/urg-make-model.ts";
import { CLOUDFLARE_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://oemautorecyclers.com";

export const OEM_SOURCE = createUrgMakeModelSource({
  source: "oem",
  expectedUrgId: "OH40",
  makesPath: "/parts/makes/",
  minimumBadgeCoverage: 0.82,
  yard: {
    code: "bluffton",
    name: "OEM Auto Recyclers",
    operator: "OEM Auto Recyclers",
    address: "481 Township Road 27",
    city: "Bluffton",
    state: "OH",
    stateName: "Ohio",
    postalCode: "45817",
    lat: 40.848850053123,
    lng: -83.867668284281,
    websiteUrl: `${ORIGIN}/`,
    phone: "800-367-1901",
    email: null,
    service: YardService.resolve("oem", "bluffton"),
    initialMinimumCount: 719,
  },
  site: {
    baseUrl: ORIGIN,
    platform: "urg-make-model",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      requestTimeoutMs: documentedOverride(
        40_000,
        "OEM URG backend pages take up to 30s+; preserve 40s legacy timeout.",
      ),
      spacingMs: documentedOverride(1_600, "Preserve OEM 1.6s per-request pacing across chunks."),
      maxAttemptsPerPage: documentedOverride(
        7,
        "Cover transient 5-minute 5xx deferrals on OEM URG origin.",
      ),
      notReadMaxRatio: documentedOverride(0.1, "Match legacy 10% maximum rejection ratio for OEM."),
    },
  },
  extraHeaders: {
    Referer: `${ORIGIN}/`,
  },
  deferrableStatuses: [502, 503, 504, ...CLOUDFLARE_ORIGIN_STATUSES],
  deferOpeningPage: true,
  arrivalsPage: { path: "/latest-arrivals/" },
  contactFields: ["address", "postalCode"],
  documentGuard: {
    strictRootTags: true,
    requireMatchingCanonical: true,
    requiredText: ["OEM Auto Recyclers"],
  },
  directory: {
    style: "classic-menu",
    routePrefix: "/parts",
    requireMakesMenuContainer: true,
    requireModelMenuId: true,
    forbidDonorCardsInDirectory: true,
    maxMakes: 1_000,
    maxModels: 1_000,
  },
  cards: {
    style: "classic",
    origin: ORIGIN,
    routePrefix: "/parts",
    maxCardsPerPage: 10_000,
    requireCarDetailsParity: true,
    requireExactSeePartsText: true,
    detailsFieldDelimiter: "next-b",
    requireAllBoldLabelsMatched: true,
    allowDuplicateDetailsFields: true,
    imageMode: "classic-all-imgs",
    dateLabels: ["arrive date", "purchase date"],
    readColorAndRow: true,
    emptyMarker: "alert-warning-no-results",
    arrivalsCountSpanId: "vehicleCount",
    continuation: { origin: ORIGIN },
  },
  records: {
    imagePrefix: "https://da8h1v3w8q6n5.cloudfront.net/oh40/images/",
    imageMode: "prefix-stock-numbered",
    imageExtensions: "jpg-jpeg",
    checkForeignCloudfrontSpill: true,
    stockRule: "nonempty-allow-missing-stock-match-tail-and-card-id",
    titleRule: "oem-model-or-arrival",
    destinationScope: "model-exact",
  },
});
