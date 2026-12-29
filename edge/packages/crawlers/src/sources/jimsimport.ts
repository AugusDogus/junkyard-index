import { YardService, documentedOverride } from "../engine/public.ts";
import { createUrgMakeModelSource } from "../platforms/urg-make-model.ts";
import { decodeHtmlText } from "../platforms/urg-make-model-html.ts";

const ORIGIN = "https://jimsimport.com";

export const JIMSIMPORT_SOURCE = createUrgMakeModelSource({
  source: "jimsimport",
  expectedUrgId: "NN38",
  makesPath: "/used-parts/makes",
  minimumBadgeCoverage: 0.95,
  yard: {
    code: "sebring-import",
    name: "Jim's Import Auto Salvage",
    operator: "Jim's Import Auto Salvage / Jim's Auto Salvage",
    address: "3636 DeSoto Rd",
    city: "Sebring",
    state: "FL",
    stateName: "Florida",
    postalCode: "33870",
    lat: 27.471305405823,
    lng: -81.429188442867,
    websiteUrl: ORIGIN,
    phone: "863-471-1177",
    email: "info@jimsimport.com",
    service: YardService.resolve("jimsimport", "sebring-import"),
    initialMinimumCount: 1_216,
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
        "Match legacy 10% maximum rejection ratio for Jim's Import.",
      ),
    },
  },
  extraHeaders: {
    Referer: `${ORIGIN}/contact/`,
    "Sec-Fetch-Site": "same-origin",
  },
  deferrableStatuses: [403, 500, 502, 503, 504],
  ownerPages: [
    {
      key: "contact",
      path: "/contact/",
      verify: (_raw, html) => {
        const text = decodeHtmlText(html).replaceAll("’", "'");

        const required = [
          "Jims Import Auto Salvage",
          "3636 DeSoto Rd",
          "Sebring",
          "33870",
          "863-471-1177",
        ];

        return required.every((claim) => text.includes(claim))
          ? null
          : "Physical owner or Sebring address claims changed on /contact/.";
      },
    },
  ],
  documentGuard: {
    strictRootTags: true,
  },
  directory: {
    style: "menu-list-id",
    routePrefix: "/used-parts",
    requireIisCont: true,
    requireApsPartsMain: true,
    excludePaths: ["/used-parts/makes"],
    maxMakes: 1_024,
    maxModels: 1_024,
  },
  cards: {
    style: "premium",
    origin: ORIGIN,
    routePrefix: "/used-parts",
    maxCardsPerPage: 499,
    requireIisContOnModels: true,
    requireApsPartsMainOnModels: true,
    requireGrid: true,
    requireCarDetailsParity: true,
    includePartsButtonDestination: true,
    imageMode: "premium-img-wrap-src",
    emptyMarker: "sorry-not-found",
    continuation: {
      origin: ORIGIN,
      exemptGalleryCarousel: true,
      checkPartialRangeText: true,
    },
  },
  records: {
    imagePrefix: "https://da8h1v3w8q6n5.cloudfront.net/nn38/images/",
    imageMode: "prefix-stock-numbered",
    imageExtensions: "jpg-jpeg-png",
    stockRule: "nonempty-match-tail-and-card-id",
    titleRule: "prefix-or-same",
    destinationScope: "model-exact",
    allowNativeEmptyModel: "confirmed-empty",
    replaceUnderscoresInMenuLabels: true,
  },
});
