import { YardService, documentedOverride } from "../engine/public.ts";
import { createUrgMakeModelSource } from "../platforms/urg-make-model.ts";
import { decodeHtmlText, readHtmlAttribute } from "../platforms/urg-make-model-html.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://centralautoliq.com";
const MAKES_URL = `${ORIGIN}/used-parts/`;

export const CENTRAL_SOURCE = createUrgMakeModelSource({
  source: "central",
  expectedUrgId: "DD15",
  makesPath: "/used-parts/",
  minimumBadgeCoverage: 0.95,
  yard: {
    code: "franklin",
    name: "Central Auto Liquidators",
    operator: "Central Auto Liquidators",
    address: "245 Davis Road",
    city: "Franklin",
    state: "NJ",
    stateName: "New Jersey",
    postalCode: "07416",
    lat: 41.1073,
    lng: -74.61807,
    websiteUrl: `${ORIGIN}/`,
    phone: "973-827-3696",
    email: null,
    service: YardService.resolve("central", "franklin"),
    initialMinimumCount: 1_985,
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
        "Match legacy 10% maximum rejection ratio for Central.",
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
      key: "root",
      path: "/",
      contactFields: ["address", "postalCode", "phone"],
      verify: (_raw, html) => {
        const text = decodeHtmlText(html);

        const hasDirectoryLink = [...html.matchAll(/<a\b[^>]*>/giu)].some(
          ([tag]) => URL.parse(readHtmlAttribute(tag, "href") ?? "", ORIGIN)?.href === MAKES_URL,
        );

        if (!text.includes("On-Site") || !hasDirectoryLink) {
          return "Official on-site scope or /used-parts/ directory link changed.";
        }

        if (
          /aps-la-card-premium|card-price/u.test(html) ||
          /<a\b[^>]*>[\s\S]*?(?:Latest|Recent) Arrivals/iu.test(html)
        ) {
          return "Homepage gained an unclassified donor or arrival surface.";
        }

        return null;
      },
    },
  ],
  documentGuard: {
    requiredTextPatterns: [/Central Auto Liquidators/iu],
  },
  directory: {
    style: "premium-links",
    routePrefix: "/used-parts",
    maxMakes: 64,
    maxModels: 128,
    forbidDonorCardsInDirectory: true,
  },
  cards: {
    style: "premium",
    origin: ORIGIN,
    routePrefix: "/used-parts",
    maxCardsPerPage: 1_000,
    requireGrid: true,
    requireWrapperParity: true,
    requireCardLinkParity: true,
    imageMode: "premium-img-lazy-or-src",
    emptyMarker: "aps-no-results-message",
    modelBindingMode: "breadcrumb-or-h1",
    continuation: {
      origin: ORIGIN,
      exemptGalleryCarousel: true,
      checkNumericAnchorsUnderPrefix: "/used-parts/",
    },
  },
  records: {
    maxEmptyModelBadge: 1,
    imagePrefix: "https://da8h1v3w8q6n5.cloudfront.net/dd15/images/",
    imageMode: "prefix-stock-numbered",
    imageExtensions: "jpg-jpeg-png-webp",
    stockRule: "printable-match-tail-optional",
    titleRule: "strict-make-or-model",
    destinationScope: "make-prefix",
  },
});
