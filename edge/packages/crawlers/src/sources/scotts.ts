import { Schema, YardService, documentedOverride } from "../engine/public.ts";
import { createUrgMakeModelSource } from "../platforms/urg-make-model.ts";
import { decodeHtmlText } from "../platforms/urg-make-model-html.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://hondapartsused.com";
const MAKES_URL = `${ORIGIN}/used-parts/makes/`;

const ApsFrontendSchema = Schema.Struct({
  makesBrowseUrl: Schema.Literal(`${MAKES_URL}#aps-search-by-makes`),
});

const isExpectedApsFrontend = Schema.is(ApsFrontendSchema);

export const SCOTTS_SOURCE = createUrgMakeModelSource({
  source: "scotts",
  expectedUrgId: "CC68,XX00",
  makesPath: "/used-parts/makes/",
  minimumBadgeCoverage: 0.95,
  yard: {
    code: "fort-collins",
    name: "Scott's Used Parts",
    operator: "Scott's Used Parts",
    address: "938 West Willox Lane",
    city: "Fort Collins",
    state: "CO",
    stateName: "Colorado",
    postalCode: "80524",
    lat: 40.5885034,
    lng: -105.0490494,
    websiteUrl: `${ORIGIN}/`,
    phone: "970-498-0662",
    email: "sales@hondapartsused.com",
    service: YardService.resolve("scotts", "fort-collins"),
    initialMinimumCount: 325,
  },
  site: {
    baseUrl: ORIGIN,
    platform: "urg-make-model",
    sharedOriginGroup: "urg:aws",
    transport: "proxy",
    limits: {
      spacingMs: documentedOverride(
        5_000,
        "Preserve Scott's conservative 5s request spacing on the shared urg:aws ALB lane.",
      ),
      maxAttemptsPerPage: documentedOverride(
        7,
        "Cover transient 5-minute 403/5xx/socket deferrals on shared urg:aws lane.",
      ),
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Scott's.",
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
      verify: (raw, html) => {
        const text = decodeHtmlText(html);
        const declarations = [...raw.matchAll(/\bvar\s+apsFrontend\s*=\s*(\{[^\n]*\});/gu)];

        if (declarations.length !== 1) {
          return "Expected one apsFrontend config declaration on homepage.";
        }

        let parsed: unknown;

        try {
          parsed = JSON.parse(declarations[0]?.[1] ?? "null");
        } catch {
          return "Malformed apsFrontend JSON declaration on homepage.";
        }

        if (
          !text.includes("full-service supplier of salvaged and used auto parts") ||
          !isExpectedApsFrontend(parsed)
        ) {
          return "Full-service scope text or apsFrontend.makesBrowseUrl changed.";
        }

        if (/aps-la-card-premium|card-price/u.test(html)) {
          return "Homepage gained an unclassified donor or arrival surface.";
        }

        return null;
      },
    },
  ],
  documentGuard: {
    requiredTextPatterns: [/Scott['’]s Used Parts/iu],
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
    requireAwaitingPartoutBanner: true,
    modelBindingMode: "breadcrumb-or-h1",
    continuation: {
      origin: ORIGIN,
      exemptGalleryCarousel: true,
      checkNumericAnchorsUnderPrefix: "/",
    },
  },
  records: {
    maxEmptyModelBadge: 1,
    imagePrefix: "https://da8h1v3w8q6n5.cloudfront.net/cc68/images/",
    imageMode: "prefix-card-id-numbered",
    imageExtensions: "jpg-jpeg-png-webp",
    stockRule: "printable-match-tail-optional",
    requireCardIdEqualsTail: true,
    titleRule: "strict-make-or-model",
    destinationScope: "make-prefix",
  },
});
