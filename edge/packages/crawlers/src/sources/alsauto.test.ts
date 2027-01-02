import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { IngestionDay, PriorRunSnapshot } from "../engine/public.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import {
  ALSAUTO_CATALOG_URL,
  ALSAUTO_MINIMUM_INVENTORY_COUNT,
  ALSAUTO_SOURCE,
  ALSAUTO_YARD_DEFINITION,
  alsautoListingUrl,
  alsautoPhotoUrl,
  parseAlsautoListing,
} from "./alsauto.ts";

const DAY: IngestionDay = "2026-12-30";

interface SyntheticCard {
  readonly lot: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly acquired?: string;
  readonly detailId?: string;
  readonly photo?: string | null;
}

function cardHtml(card: SyntheticCard): string {
  const detailId = card.detailId ?? `20000${card.lot.slice(0, 5)}`;
  const detailUrl = `https://www.alsautosalvagewi.com/latest-inventory/vehicle/${detailId}`;

  const photo =
    card.photo === null
      ? null
      : (card.photo ??
        `https://cs.copart.com/v1/AUTH_svc.pdoc00001/ids-c-prod-lpp/1026/${card.lot}_ful.jpg`);

  const imgTag =
    photo === null
      ? `<img data-inventory-card-image alt="placeholder" loading="lazy">`
      : `<img src="${photo}" data-inventory-card-image data-photo-fallback="${photo}" alt="${card.year} ${card.make} ${card.model} vehicle" loading="lazy">`;

  return `<article class="inventory-card">
  <a href="${detailUrl}" class="inventory-photo" aria-label="View ${card.year} ${card.make} ${card.model}">
    ${imgTag}
  </a>
  <div class="inventory-card-content">
    <span class="inventory-card-date">${card.acquired ?? "Dec 21, 2026"}</span>
    <h3><a href="${detailUrl}">${card.year} ${card.make} ${card.model}</a></h3>
    <div class="inventory-card-meta">Lot #${card.lot}</div>
    <a class="inventory-card-action" href="${detailUrl}">VIEW VEHICLE</a>
  </div>
</article>`;
}

function listingPageHtml(cards: readonly SyntheticCard[], page: number, hasNext: boolean): string {
  const pagination = hasNext
    ? `<nav class="inventory-pagination" aria-label="Vehicle listing pages">
         <span class="inventory-page-disabled">Previous</span>
         <span>Page ${page} of ${page + 1}</span>
         <a href="${ALSAUTO_CATALOG_URL}?page=${page + 1}">Next</a>
       </nav>`
    : `<nav class="inventory-pagination" aria-label="Vehicle listing pages">
         <span class="inventory-page-disabled">Previous</span>
         <span>Page ${page} of ${page}</span>
       </nav>`;

  const total = (page - 1) * 18 + cards.length + Number(hasNext);

  return `<html lang="en">
<link rel="canonical" href="${ALSAUTO_CATALOG_URL}">
<p>Al's Auto Salvage</p><a href="tel:+14144251890">Call</a><address>10942 S 124th Street<br>Franklin, WI 53132</address>
<p>${total} records listed · Newest records first</p>
<body>
<section>
  <div class="inventory-card-grid">
    ${cards.map(cardHtml).join("\n")}
  </div>
  ${pagination}
</section>
</body>
</html>`;
}

describe("Al's Auto Salvage yard metadata and URL builders", () => {
  test("declares exact yard metadata, static roster, lot identity, and proxy transport", () => {
    expect(ALSAUTO_SOURCE.source).toBe("alsauto");
    expect(ALSAUTO_SOURCE.identityMode).toBe("vin-or-yard-id");
    expect(ALSAUTO_SOURCE.site.transport).toBe("proxy");
    expect(ALSAUTO_SOURCE.yards.kind).toBe("static");

    if (ALSAUTO_SOURCE.yards.kind === "discovered") throw new Error("Expected static roster.");

    expect(ALSAUTO_SOURCE.yards.yards).toHaveLength(1);
    expect(ALSAUTO_SOURCE.yards.yards[0]).toMatchObject({
      code: "franklin",
      name: "Al's Auto Salvage",
      operator: "Al's Auto Salvage",
      address: "10942 S 124th Street",
      city: "Franklin",
      state: "WI",
      stateName: "Wisconsin",
      postalCode: "53132",
      lat: 42.854344204484,
      lng: -88.069801192946,
      phone: "414-425-1890",
      email: "alsautosales@gmail.com",
      websiteUrl: ALSAUTO_CATALOG_URL,
      service: { kind: "full_service" },
      initialMinimumCount: ALSAUTO_MINIMUM_INVENTORY_COUNT,
    });

    expect(ALSAUTO_YARD_DEFINITION.initialMinimumCount).toBe(231);
  });

  test("builds listing URLs and rejects out-of-range values", () => {
    expect(alsautoListingUrl(1)).toBe("https://www.alsautosalvagewi.com/latest-inventory");
    expect(alsautoListingUrl(2)).toBe("https://www.alsautosalvagewi.com/latest-inventory?page=2");
    expect(() => alsautoListingUrl(0)).toThrow(/outside the 1-/u);
    expect(() => alsautoListingUrl(61)).toThrow(/outside the 1-/u);
  });

  test("locks down Copart photo URL host, path, and extension", () => {
    expect(
      alsautoPhotoUrl(
        "https://cs.copart.com/v1/AUTH_svc.pdoc00001/ids-c-prod-lpp/1026/5d88d815ffdd43a29bd2f0bcf574f1fe_ful.jpg",
      ),
    ).toBe(
      "https://cs.copart.com/v1/AUTH_svc.pdoc00001/ids-c-prod-lpp/1026/5d88d815ffdd43a29bd2f0bcf574f1fe_ful.jpg",
    );
    expect(
      alsautoPhotoUrl(
        "https://cs.copart.com/v1/AUTH_svc.pdoc00001/lpp/1026/abcdef_thb.jpg?v=5#frag",
      ),
    ).toBe("https://cs.copart.com/v1/AUTH_svc.pdoc00001/lpp/1026/abcdef_thb.jpg");
    expect(alsautoPhotoUrl("http://cs.copart.com/v1/AUTH_x/a.jpg")).toBeNull();
    expect(alsautoPhotoUrl("https://evil.example/v1/AUTH_x/a.jpg")).toBeNull();
    expect(alsautoPhotoUrl("https://cs.copart.com/v1/AUTH_x/a.php")).toBeNull();
    expect(alsautoPhotoUrl(null)).toBeNull();
    expect(alsautoPhotoUrl("")).toBeNull();
  });
});

describe("Al's listing parser", () => {
  test("parses inventory-card year, make, model, lot, acquired date, photo, and details URL", () => {
    const html = listingPageHtml(
      [
        {
          lot: "73195266",
          year: 2023,
          make: "CHEVROLET",
          model: "TRAILBLAZER LT",
          acquired: "Dec 21, 2026",
        },
        {
          lot: "64812296",
          year: 2011,
          make: "TOYOTA",
          model: "CAMRY HYBRID",
          acquired: "Dec 21, 2026",
        },
      ],
      1,
      false,
    );

    const parsed = parseAlsautoListing(html, 1);

    expect(parsed.hasNext).toBe(false);
    expect(parsed.cards).toHaveLength(2);
    expect(parsed.cards[0]).toMatchObject({
      lot: "73195266",
      year: 2023,
      rawMake: "CHEVROLET",
      canonicalMake: "Chevrolet",
      model: "TRAILBLAZER LT",
      acquired: "2026-12-21",
      imageUrl: "https://cs.copart.com/v1/AUTH_svc.pdoc00001/ids-c-prod-lpp/1026/73195266_ful.jpg",
      detailsUrl: "https://www.alsautosalvagewi.com/latest-inventory/vehicle/2000073195",
    });
    expect(parsed.cards[1]).toMatchObject({
      lot: "64812296",
      year: 2011,
      rawMake: "TOYOTA",
      canonicalMake: "Toyota",
      model: "CAMRY HYBRID",
    });
  });

  test("marks final page when pagination lacks a Next link to page N+1", () => {
    const html = listingPageHtml(
      [{ lot: "77529506", year: 2006, make: "PONTIAC", model: "G6 SE" }],
      3,
      false,
    );

    const parsed = parseAlsautoListing(html, 3);

    expect(parsed.hasNext).toBe(false);
    expect(parsed.cards).toHaveLength(1);
  });

  test("fails closed on truncated HTML, missing card grid, or missing card fields", () => {
    const good = listingPageHtml(
      [{ lot: "11111111", year: 2020, make: "FORD", model: "FOCUS SE" }],
      1,
      false,
    );

    expect(() => parseAlsautoListing(good.slice(0, 200), 1)).toThrow(/truncated/iu);
    expect(() => parseAlsautoListing("<html><body></body></html>", 1)).toThrow(
      /inventory-card-grid/iu,
    );
    expect(() =>
      parseAlsautoListing(`<html><body><div class="inventory-card-grid"></div></body></html>`, 1),
    ).toThrow(/zero inventory cards/iu);

    const missingLot = `<html><body><div class="inventory-card-grid">
      <article class="inventory-card">
        <div class="inventory-card-content"><h3>2020 FORD FOCUS SE</h3></div>
      </article>
    </div></body></html>`;

    expect(() => parseAlsautoListing(missingLot, 1)).toThrow(/Lot # or valid YMM/iu);

    const badYmm = `<html><body><div class="inventory-card-grid">
      <article class="inventory-card">
        <div class="inventory-card-content">
          <h3>No year model text</h3>
          <div class="inventory-card-meta">Lot #11111111</div>
        </div>
      </article>
    </div></body></html>`;

    expect(() => parseAlsautoListing(badYmm, 1)).toThrow(/Lot # or valid YMM/iu);
  });
});

function listingPageEntry(page: number, html: string): RecordedPageEntry {
  const url = alsautoListingUrl(page);

  return {
    envelope: {
      version: 1,
      source: "alsauto",
      day: DAY,
      runId: "alsauto-unit",
      request: { method: "GET", url, requestBody: null },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    },
    bodyText: html,
  };
}

const card = { lot: "73195266", year: 2023, make: "CHEVROLET", model: "TRAILBLAZER LT" };
const firstPage = Array.from({ length: 18 }, (_, i) => ({ ...card, lot: String(73195266 + i) }));
const opening = listingPageHtml(firstPage, 1, true);
const closing = listingPageHtml([{ ...card, lot: "01234567" }], 2, false);

function replay(first: string, last: string, priorState?: PriorRunSnapshot) {
  const recording: RecordedRun = {
    source: "alsauto",
    day: DAY,
    runId: "alsauto-unit",
    pages: [listingPageEntry(1, first), listingPageEntry(2, last)],
  };

  return Effect.runPromise(
    replayRecordedRun({
      definition: {
        ...ALSAUTO_SOURCE,
        yards: { kind: "static", yards: [{ ...ALSAUTO_YARD_DEFINITION, initialMinimumCount: 1 }] },
      },
      recording,
      priorState,
    }),
  );
}

test("rejects a foreign redirect even when the listing is valid", () => {
  const { pages, initialState } = ALSAUTO_SOURCE.start();
  const [page] = pages;

  if (page === undefined) throw new Error("Missing first Franklin listing request.");

  expect(() =>
    ALSAUTO_SOURCE.read(
      page,
      {
        finalUrl: "https://example.org/latest-inventory",
        status: 200,
        fetchedAt: Date.now(),
        cache: { cfCacheStatus: null, ageSeconds: null },
        contentType: "text/html",
        bytes: Buffer.byteLength(opening),
        body: opening,
      },
      { state: initialState },
    ),
  ).toThrow(/redirect/u);
});

test("only requests listings and keeps leading zeroes in stable lot identities across runs", async () => {
  const parsed = parseAlsautoListing(opening, 1);
  expect(parsed.hasNext).toBe(true);
  expect(parsed.total).toBe(19);
  const [row] = parsed.cards;

  if (row === undefined) throw new Error("Missing test card.");
  expect(ALSAUTO_SOURCE.toVehicle(row, ALSAUTO_YARD_DEFINITION)).toMatchObject({
    vehicle: { vin: "", stockNumber: card.lot },
  });
  const first = await replay(opening, closing);
  expect(first.finalOutcome._tag).toBe("Complete");
  expect(first.finalOutcome).toMatchObject({
    counts: { accepted: 19, rejected: 0, duplicates: 0 },
  });
  expect(first.requestsServed).toBe(2);
  const vehicles = first.vehicles.map((entry) => entry.vehicle);
  expect(vehicles.map((v) => v.vin)).toContain("~nv1:alsauto:franklin:01234567:g1");

  const next = await replay(opening, closing, {
    priorCountsByYard: new Map([["franklin", 19]]),
    priorVehiclesByYard: new Map([["franklin", vehicles]]),
  });

  expect(next.requestsServed).toBe(2);
  expect(next.vehicles.map((entry) => entry.vehicle)).toEqual(vehicles);
});

test("does not reuse prior VINs and the engine holds a real VIN loss above 30%", async () => {
  const run = await replay(opening, closing);

  const prior = run.vehicles.map(({ vehicle }, i) =>
    i < 5 ? { ...vehicle, vin: `1HGCM82633A00500${i}` } : vehicle,
  );

  const held = await replay(opening, closing, {
    priorCountsByYard: new Map([["franklin", 19]]),
    priorVehiclesByYard: new Map([["franklin", prior]]),
  });

  expect(held.requestsServed).toBe(2);
  expect(held.finalOutcome).toMatchObject({
    outcomes: [{ detail: "Real-VIN loss share 100.0% (5/5) > 30%." }],
  });
  expect(held.vehicles).toHaveLength(0);
});

test.each(["'", "\u2019", "&#39;", "&#039;", "&#x27;", "&apos;"])(
  "accepts the yard name written with %s",
  (apostrophe) => {
    const html = opening.replace("Al's Auto Salvage", `Al${apostrophe}s Auto Salvage`);

    expect(parseAlsautoListing(html, 1).cards).toHaveLength(18);
  },
);

test("rejects malformed lots, foreign yard evidence, missing cards and broken pagination", () => {
  for (const lot of ["", "1234567", "123456789", "12345ABC", "1234 5678"]) {
    expect(() =>
      parseAlsautoListing(opening.replace(`Lot #${card.lot}`, `Lot #${lot}`), 1),
    ).toThrow(/Lot #/u);
  }

  for (const bad of [
    opening.replace("Al's Auto Salvage", "Madison Auto Salvage"),
    opening.replace("</article>", '<div class="inventory-card-meta">Lot #12345678</div></article>'),
    opening.replace('rel="canonical"', 'rel="external"'),
    opening.replace(`${ALSAUTO_CATALOG_URL}/vehicle/`, "https://example.org/vehicle/"),
    opening.replace("Dec 21, 2026", "Feb 31, 2026"),
    opening.replace(cardHtml(card), ""),
    opening.replace("Page 1 of 2", "Page 2 of 2"),
    opening.replace("19 records", "18 records"),
    opening.replace("page=2", "page=3"),
    opening.replace(">Next<", ">End<"),
    opening.replace("19 records", "1081 records").replace("Page 1 of 2", "Page 1 of 61"),
  ])
    expect(() => parseAlsautoListing(bad, 1)).toThrow();
});

test("duplicates within or across pages and a changed total stop publication", async () => {
  for (const [first, last] of [
    [opening.replace("Lot #73195267", "Lot #73195266"), closing],
    [opening, closing.replace("Lot #01234567", `Lot #${card.lot}`)],
    [opening.replace("19 records", "20 records"), closing],
  ] satisfies [string, string][]) {
    const run = await replay(first, last);
    expect(run.finalOutcome._tag).toBe("Failed");
    expect(run.vehicles).toHaveLength(0);
  }
});
