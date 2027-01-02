import { YardService, documentedOverride } from "../engine/public.ts";
import { createUrgMakeModelSource } from "../platforms/urg-make-model.ts";
import { decodeHtmlText } from "../platforms/urg-make-model-html.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://prattsautosalvage.com";

export const PRATT_SOURCE = createUrgMakeModelSource({
  source: "pratt",
  expectedUrgId: "AR18",
  makesPath: "/parts/makes/",
  minimumBadgeCoverage: 0.95,
  yard: {
    code: "hoxie",
    name: "Pratt's Auto Salvage",
    operator: "Pratt's Auto Salvage",
    address: "170 Industrial Dr",
    city: "Hoxie",
    state: "AR",
    stateName: "Arkansas",
    postalCode: "72433",
    lat: 36.0533113,
    lng: -90.98447689999999,
    websiteUrl: `${ORIGIN}/`,
    phone: "800-348-6680",
    email: null,
    service: YardService.resolve("pratt", "hoxie"),
    initialMinimumCount: 1_977,
  },
  site: {
    baseUrl: ORIGIN,
    platform: "urg-make-model",
    sharedOriginGroup: "urg:66.42.115.19",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      spacingMs: documentedOverride(
        3_500,
        "Match Lambert 3.5s pacing on shared Vultr/Cloudways server 66.42.115.19.",
      ),
      maxAttemptsPerPage: documentedOverride(
        7,
        "Cover transient 5-minute 403/5xx/socket deferrals on shared 66.42.115.19 origin.",
      ),
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Pratt.",
      ),
    },
  },
  extraHeaders: {
    // Since Dec 9, 2026 /parts/ pages without urg_hc=1 return a JS cookie interstitial.
    Cookie: "urg_hc=1",
  },
  deferrableStatuses: [403, ...TRANSIENT_ORIGIN_STATUSES],
  ownerPages: [
    {
      key: "home",
      path: "/",
      contactFields: ["address", "postalCode"],
      verify: (_raw, html) =>
        decodeHtmlText(html).replaceAll("’", "'").includes("Pratt's Auto Salvage")
          ? null
          : "Official Hoxie yard identity changed on homepage.",
    },
  ],
  arrivalsPage: {
    path: "/latest-arrivals/",
    needsPublishedModels: true,
  },
  documentGuard: {
    strictRootTags: true,
    rejectUrgHcInterstitial: true,
  },
  directory: {
    style: "classic-menu",
    routePrefix: "/parts",
    requireIisCont: true,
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
    emptyHeadingTag: "title",
    emptyHeadingSuffix: " - Pratt's Auto Salvage",
    allowAmpersandEmptyHeadingVariant: true,
    arrivalsTitle: "Latest Arrivals | Pratt's Auto Salvage",
    continuation: {
      origin: ORIGIN,
      checkPartialRangeText: true,
    },
  },
  records: {
    maxEmptyModelBadge: 1,
    imagePrefix: "https://da8h1v3w8q6n5.cloudfront.net/ar18/images/",
    imageMode: "prefix-any-image",
    imageExtensions: "jpg-jpeg-png-webp",
    stockRule: "nullable-unvalidated",
    titleRule: "pratt-model-or-arrival",
    destinationScope: "model-exact",
    checkInquiryAssertion: "pratt",
    rewriteAmpersandModelRoutes: true,
  },
});
