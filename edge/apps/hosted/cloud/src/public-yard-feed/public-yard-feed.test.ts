import { expect, test } from "bun:test";
import { Schema } from "effect";
import { isBuyerRead } from "../infrastructure/marketing-ingress.ts";
import { PublicYardFeed } from "./contract.ts";
import { checkPublicFeedRateLimit, createPublicFeedRateLimiter } from "./rate-limit.ts";
import {
  clampFeedLimit,
  normalizeFeedSort,
  parseFeedYear,
  parseInternalYardFeedSlug,
  parsePublicYardFeedSlug,
  resolvePublicDetailsUrl,
  resolvePublicPhotoUrls,
} from "./response.ts";

test("parsePublicYardFeedSlug and parseInternalYardFeedSlug validate canonical slugs", () => {
  expect(parsePublicYardFeedSlug("/api/public/yards/leblancs-auto-bennington/feed")).toBe(
    "leblancs-auto-bennington",
  );
  expect(parsePublicYardFeedSlug("/api/public/yards/M-And-K-Used-Auto-Parts/feed")).toBe(
    "m-and-k-used-auto-parts",
  );
  expect(parsePublicYardFeedSlug("/api/public/yards//feed")).toBeNull();
  expect(parsePublicYardFeedSlug("/api/public/yards/bad_slug!/feed")).toBeNull();
  expect(parsePublicYardFeedSlug("/api/public/yards/%ZZ/feed")).toBeNull();
  expect(parsePublicYardFeedSlug("/api/public/yards/leblancs-auto-bennington")).toBeNull();

  expect(parseInternalYardFeedSlug("/internal/public-yard-feed/biloxi-auto-recycling")).toBe(
    "biloxi-auto-recycling",
  );
  expect(parseInternalYardFeedSlug("/internal/public-yard-feed/a/b")).toBeNull();
});

test("limit, year, and sort query helpers clamp cleanly", () => {
  expect(clampFeedLimit(null)).toBe(24);
  expect(clampFeedLimit("0")).toBe(24);
  expect(clampFeedLimit("-5")).toBe(24);
  expect(clampFeedLimit("12")).toBe(12);
  expect(clampFeedLimit("60")).toBe(60);
  expect(clampFeedLimit("250")).toBe(60);

  expect(parseFeedYear(null)).toBeNull();
  expect(parseFeedYear("2018")).toBe(2018);
  expect(parseFeedYear("99")).toBeNull();
  expect(parseFeedYear("1800")).toBeNull();

  expect(normalizeFeedSort(null)).toBe("newest");
  expect(normalizeFeedSort("year_desc")).toBe("year_desc");
  expect(normalizeFeedSort("year_asc")).toBe("year_asc");
  expect(normalizeFeedSort("random")).toBe("newest");
});

test("resolvePublicPhotoUrls builds WebP proxy and absolute R2 URLs safely", () => {
  expect(resolvePublicPhotoUrls(null)).toEqual({ photoUrl: null, photoFallbackUrl: null });
  expect(resolvePublicPhotoUrls("javascript:alert(1)")).toEqual({
    photoUrl: null,
    photoFallbackUrl: null,
  });

  const r2 = resolvePublicPhotoUrls("/donor-photos/abc123.jpg");
  expect(r2.photoUrl).toBe("https://junkyardindex.com/donor-photos/abc123.jpg");

  const external = resolvePublicPhotoUrls(
    "https://d1vnbry5hm94g5.cloudfront.net/ZY/WD/DF/FG/I-T.jpg",
  );

  expect(external.photoUrl).toContain("https://wsrv.nl/?");
  expect(external.photoUrl).toContain("output=webp");
  expect(external.photoFallbackUrl).toBe(
    "https://d1vnbry5hm94g5.cloudfront.net/ZY/WD/DF/FG/I-T.jpg",
  );
});

test("resolvePublicDetailsUrl rewrites broken URG links and keeps unaffected links", () => {
  expect(
    resolvePublicDetailsUrl("https://tilghmansautoparts.com/used-parts/ACURA/ILX/UI0212/2017"),
  ).toBe("https://tilghmansautoparts.com/used-parts/ACURA/ILX/#UI0212");

  expect(
    resolvePublicDetailsUrl("https://dentonauto.com/used-parts/FORD/FORD_F150_PICKUP/AD6756/2018"),
  ).toBe("https://dentonauto.com/used-parts/FORD/FORD_F150_PICKUP/#AD6756");

  expect(
    resolvePublicDetailsUrl(
      "https://alliedautowrecking.com/parts/FORD/FORD_F350SD_PICKUP/26G091/2002",
    ),
  ).toBe("https://alliedautowrecking.com/parts/FORD/FORD_F350SD_PICKUP/26G091/2002");

  expect(resolvePublicDetailsUrl("https://leblancsauto.hollanderstores.com/")).toBe(
    "https://leblancsauto.hollanderstores.com/",
  );
  expect(resolvePublicDetailsUrl(null)).toBeNull();
});

test("rate limiter enforces 60 requests per minute per client IP", () => {
  const limiter = createPublicFeedRateLimiter(3);
  const headers = { "cf-connecting-ip": "203.0.113.10" };
  const baseMs = 1_700_000_000_000;

  expect(checkPublicFeedRateLimit(headers, baseMs, limiter).allowed).toBe(true);
  expect(checkPublicFeedRateLimit(headers, baseMs + 100, limiter).allowed).toBe(true);
  expect(checkPublicFeedRateLimit(headers, baseMs + 200, limiter).allowed).toBe(true);

  const blocked = checkPublicFeedRateLimit(headers, baseMs + 300, limiter);
  expect(blocked.allowed).toBe(false);
  expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(59);

  // Separate client IP is unaffected
  expect(
    checkPublicFeedRateLimit({ "cf-connecting-ip": "203.0.113.11" }, baseMs + 300, limiter).allowed,
  ).toBe(true);

  // Window resets after 60s
  expect(checkPublicFeedRateLimit(headers, baseMs + 60_001, limiter).allowed).toBe(true);
});

test("PublicYardFeed schema validates lean zero-PII response and ingress allows only public feed", () => {
  const feed = Schema.decodeUnknownSync(PublicYardFeed)({
    yard: {
      slug: "leblancs-auto-bennington",
      name: "LeBlanc's Auto",
      address: "37 Willow Rd",
      city: "Bennington",
      state: "VT",
      postalCode: "05201",
      phone: "(802) 442-2308",
      hours: null,
      service: "Full-service",
      mapsUrl: "https://www.google.com/maps/search/?api=1&query=LeBlancs+Auto",
      appleMapsUrl: "https://maps.apple.com/?q=LeBlancs+Auto",
      vehicleCount: 548,
      photoCount: 534,
      topMakes: [{ make: "Subaru", count: 84 }],
      updatedAt: 1797765057591,
      jyiUrl: "https://junkyardindex.com/junkyards/vermont/leblancs-auto-bennington",
      email: "owner@example.com",
      source: "hollanderstores",
    },
    vehicles: [
      {
        vin: "4S4BSANC5H3210001",
        year: 2017,
        make: "Subaru",
        model: "Outback",
        trim: "2.5i Limited",
        engine: "2.5L H4",
        transmission: "CVT",
        color: "Green",
        stockNumber: "VT1001",
        photoUrl: "https://wsrv.nl/?url=https%3A%2F%2Fexample.com%2F1.jpg&w=640&q=78&output=webp",
        photoFallbackUrl: "https://example.com/1.jpg",
        section: null,
        row: null,
        space: null,
        addedAt: 1797500761,
        detailsUrl: "https://leblancsauto.hollanderstores.com/",
      },
    ],
    meta: {
      matchedCount: 548,
      limit: 24,
      query: null,
      make: null,
      year: null,
      photosOnly: false,
      sort: "newest",
      generatedAt: "2026-12-21T11:00:00.000Z",
    },
  });

  expect(feed.yard.slug).toBe("leblancs-auto-bennington");
  expect("email" in feed.yard).toBe(false);
  expect("source" in feed.yard).toBe(false);

  expect(isBuyerRead("/api/public/yards/leblancs-auto-bennington/feed", new Set())).toBe(true);
  expect(isBuyerRead("/yard-preview/leblancs-auto-bennington", new Set())).toBe(false);
  expect(isBuyerRead("/api/yard-preview/leblancs-auto-bennington", new Set())).toBe(false);
});
