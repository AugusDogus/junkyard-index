import { YardService, documentedOverride } from "../engine/public.ts";
import { createUrgMakeModelSource } from "../platforms/urg-make-model.ts";
import { decodeHtmlText } from "../platforms/urg-make-model-html.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://dentonauto.com";

export const DENTON_SOURCE = createUrgMakeModelSource({
  source: "denton",
  expectedUrgId: "KS12",
  makesPath: "/used-parts/makes/",
  makeTrailingSlash: true,
  minimumBadgeCoverage: 0.95,
  yard: {
    code: "KS12",
    name: "Denton Auto Parts",
    operator: "Denton Auto Salvage",
    address: "14580 South Topeka Ave",
    city: "Carbondale",
    state: "KS",
    stateName: "Kansas",
    postalCode: "66414",
    lat: 38.80331100000001,
    lng: -95.686134,
    websiteUrl: `${ORIGIN}/`,
    phone: "785-437-2223",
    email: "parts@dentonauto.com",
    mapUrl: "38.80331100000001,-95.686134",
    service: YardService.resolve("denton", "KS12"),
    initialMinimumCount: 765,
  },
  site: {
    baseUrl: ORIGIN,
    platform: "urg-make-model",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      spacingMs: documentedOverride(
        3_500,
        "Preserve Denton 3.5s per-request pacing across URG model pages.",
      ),
      maxAttemptsPerPage: documentedOverride(
        7,
        "Cover transient 5-minute 403/5xx deferrals on Denton URG origin.",
      ),
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Denton.",
      ),
    },
  },
  deferrableStatuses: [403, ...TRANSIENT_ORIGIN_STATUSES],
  ownerPages: [
    {
      key: "about",
      path: "/about-us/",
      verify: (_raw, html) => {
        const text = decodeHtmlText(html);

        return text.includes("all of our inventory to our Carbondale store") &&
          text.includes(
            "Denton Auto Salvage is a second-generation family-owned business established in 1965",
          )
          ? null
          : "Own-yard inventory and operator assertions on /about-us/ changed.";
      },
    },
    {
      key: "contact",
      path: "/contact/",
      contactFields: ["address", "postalCode", "phone", "mapUrl"],
    },
  ],
  arrivalsPage: { path: "/iislatestarrivals/" },
  documentGuard: {
    strictRootTags: true,
  },
  directory: {
    style: "classic-menu",
    routePrefix: "/used-parts",
    requireIisCont: true,
    requireMakesMenuContainer: true,
    requireModelMenuId: true,
    maxMakes: 1_024,
    maxModels: 1_024,
  },
  cards: {
    style: "classic",
    origin: ORIGIN,
    routePrefix: "/used-parts",
    maxCardsPerPage: 499,
    requireIisContOnModels: true,
    requireCarDetailsParity: true,
    requireExactSeePartsText: true,
    requireAllBoldLabelsMatched: true,
    allowDuplicateDetailsFields: true,
    imageMode: "classic-data-src-all",
    dateLabels: ["enter date"],
    emptyMarker: "text-no-results",
    arrivalsRequireCardDeckContainer: true,
    continuation: {
      origin: ORIGIN,
      checkPartialRangeText: true,
    },
  },
  records: {
    imagePrefix: "https://da8h1v3w8q6n5.cloudfront.net/ks12/images/",
    imageMode: "prefix-stock-dir",
    imageExtensions: "jpg-jpeg-png-webp",
    checkForeignCloudfrontSpill: true,
    stockRule: "optional-match-tail-if-present",
    titleRule: "denton-model-or-arrival",
    destinationScope: "model-exact",
    quarantinedDestinations: [
      // Original stock control redirected here and returned 503 on 2026-11-11; keep quarantined.
      "https://dentonauto.com/used-parts/HYUNDAI/SANTA_FE/AD80068/2019",
    ],
  },
});
