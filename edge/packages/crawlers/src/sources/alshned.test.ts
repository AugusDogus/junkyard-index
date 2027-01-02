import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { CensusVehicle, IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import {
  ALSHNED_SOURCE,
  parseAlshnedCatalogPage,
  parseAlshnedDetail,
  parseAlshnedOwner,
} from "./alshned.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://alshnedauto.com";
const CONTACT_URL = `${ORIGIN}/pages/contact`;
const CATALOG_URL = `${ORIGIN}/collections/new-arrivals-1`;

const FOOTER =
  "<footer>Alshned Auto Parts | 1231 Hayes Blvd suite b, Bristol, Pennsylvania 19007, United States | +1 267-818-9509</footer>";

function wrapDoc(canonical: string, inner: string): string {
  return `<!doctype html><html><head><link rel="canonical" href="${canonical}"></head><body>${inner}${FOOTER}</body></html>`;
}

function makeContactHtml(): string {
  return wrapDoc(
    CONTACT_URL,
    "<main>1231 Hayes Blvd suite b, Bristol, Pennsylvania 19007, United States</main>",
  );
}

function makeCatalogHtml(
  url: string,
  page: number,
  total: number,
  cards: readonly { readonly handle: string; readonly title: string; readonly vendor: string }[],
  nextUrl: string | null,
): string {
  const items = cards
    .map(
      (c) =>
        `<li class="grid__item"><a href="/products/${c.handle}">img</a><h3>${c.title}</h3><a href="/products/${c.handle}"><h3>${c.title}</h3></a><div class="caption-with-letter-spacing">${c.vendor}</div></li>`,
    )
    .join("");

  const lastPage = Math.ceil(total / 24);

  const nav =
    lastPage > 1
      ? `<nav class="pagination"><span aria-current="page">${page}</span>${
          nextUrl !== null ? `<a href="${nextUrl}" aria-label="Next page">Next</a>` : ""
        }</nav>`
      : "";

  return wrapDoc(
    url,
    `<span id="ProductCount">${total} products</span><span id="ProductCountDesktop">${total} products</span><ul id="product-grid">${items}</ul>${nav}`,
  );
}

function makeDetailHtml(input: {
  readonly handle: string;
  readonly title: string;
  readonly heading?: string;
  readonly vendor: string;
  readonly vin: string;
  readonly jsonVin?: string;
  readonly visibleVinLine?: string;
  readonly jsonDescription?: string;
  readonly stock?: string | null;
  readonly inStock?: boolean;
}): string {
  const url = `${ORIGIN}/products/${input.handle}`;

  const offer: {
    readonly availability: string;
    readonly url: string;
    readonly sku?: string;
  } =
    input.stock === null
      ? {
          availability:
            input.inStock === false
              ? "https://schema.org/OutOfStock"
              : "https://schema.org/InStock",
          url: `${url}?variant=1`,
        }
      : {
          availability:
            input.inStock === false
              ? "https://schema.org/OutOfStock"
              : "https://schema.org/InStock",
          url: `${url}?variant=1`,
          sku: input.stock ?? "SKU-1",
        };

  const jsonLd = JSON.stringify({
    "@type": "Product",
    name: input.title,
    url,
    description:
      input.jsonDescription ?? `VIN: ${input.jsonVin ?? input.vin}\nExterior Color: Black`,
    brand: { name: input.vendor },
    image: [`${ORIGIN}/cdn/shop/files/${input.handle}.jpg?v=12345`],
    offers: [offer],
  });

  return wrapDoc(
    url,
    `<script type="application/ld+json">${jsonLd}</script><div class="product__description"><h2>${input.heading ?? input.title}</h2>\n<p>${input.visibleVinLine ?? `VIN: ${input.vin}`}<br>Exterior Color: Black<br>Engine: 3.6L V6<br>Transmission: Automatic</p></div>`,
  );
}

function rec(url: string, bodyText: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "alshned",
      day: DAY,
      runId: "alshned-test",
      request: { method: "GET", url },
      response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
    },
    bodyText,
  };
}

describe("alshned unified-engine source", () => {
  test("validates Bristol owner, catalog pagination, and donor JSON-LD / HTML reconciliation", () => {
    expect(parseAlshnedOwner(makeContactHtml()).ok).toBe(true);
    expect(parseAlshnedOwner(makeContactHtml().replaceAll("Bristol", "Camden")).ok).toBe(true);
    expect(parseAlshnedOwner(makeContactHtml().replaceAll("Alshned", "Other")).ok).toBe(false);

    const card = {
      handle: "donor-vehicle-2017-buick-lacrosse-black",
      title: "Donor vehicle 2017 Buick LaCrosse Black",
      vendor: "Buick",
    };

    const page = parseAlshnedCatalogPage(
      makeCatalogHtml(CATALOG_URL, 1, 1, [card], null),
      CATALOG_URL,
    );

    expect(page.cards).toHaveLength(1);
    expect(page.nextUrl).toBeNull();

    const firstCard = page.cards[0];
    expect(firstCard).toBeDefined();

    if (firstCard === undefined) return;

    const donor = parseAlshnedDetail(
      makeDetailHtml({ ...card, vin: "1G4ZP5SS8HU100001" }),
      firstCard,
    );

    expect(donor.reasons).toHaveLength(0);
    expect(donor.status).toBe("active");
    expect(donor.engine).toBe("3.6L V6");
  });

  describe("JSON-LD VIN claims with HTML entities", () => {
    const vin = "5N1DL0MM0JC513265";
    const otherVin = "5N1DL0MM2JC513266";
    const title = "Donor vehicle 2018 Infiniti QX60 White";
    const handle = "donor-vehicle-2018-infiniti-qx60-white";
    const card = { id: handle, url: `${ORIGIN}/products/${handle}`, title, meta: "Infiniti" };

    const parseWithDescription = (jsonDescription: string) =>
      parseAlshnedDetail(
        makeDetailHtml({
          handle,
          title,
          vendor: "Infiniti",
          vin,
          visibleVinLine: `VIN#&nbsp;${vin}`,
          jsonDescription,
        }),
        card,
      );

    test.each([
      `VIN#&nbsp;${vin}`,
      `VIN: &#160;${vin}`,
      `VIN#&#xA0;${vin}`,
      `Mileage: 90,000\r\nVIN#&nbsp;${vin}&nbsp;\r\nExterior Color: White`,
    ])("accepts a matching claim: %j", (description) => {
      const donor = parseWithDescription(description);

      expect(donor.reasons).toEqual([]);
      expect(donor.status).toBe("active");
      expect(donor.vin).toBe(vin);
      expect(donor.extraObservedVins).toEqual([vin]);
    });

    test.each([
      ["a different VIN", `VIN#&nbsp;${otherVin}`],
      ["two VINs on separate lines", `VIN#&nbsp;${vin}\nVIN#&nbsp;${otherVin}`],
      ["two VINs separated by a bare carriage return", `VIN#&nbsp;${vin}\rVIN#&nbsp;${otherVin}`],
      ["two VINs on one line", `VIN#&nbsp;${vin}&nbsp;${otherVin}`],
      ["no VIN", "Exterior Color: White"],
    ])("rejects %s", (_label, description) => {
      expect(parseWithDescription(description).reasons).toContain("conflicting-native-vin");
    });
  });

  test("fails closed on mismatched canonical URL or missing footer attribution", () => {
    expect(() =>
      parseAlshnedCatalogPage(
        makeContactHtml().replace(FOOTER, "<footer>Other</footer>"),
        CATALOG_URL,
      ),
    ).toThrow();
  });

  test("replays multi-donor catalog + detail pages cleanly with excluded out-of-stock donor", async () => {
    const c1 = {
      handle: "donor-vehicle-2017-buick-lacrosse-black",
      title: "Donor vehicle 2017 Buick LaCrosse Black",
      vendor: "Buick",
    };

    const c2 = {
      handle: "donor-vehicle-2018-honda-accord-white",
      title: "Donor vehicle 2018 Honda Accord White",
      vendor: "Honda",
    };

    const recording: RecordedRun = {
      source: "alshned",
      day: DAY,
      runId: "alshned-test",
      pages: [
        rec(CONTACT_URL, makeContactHtml()),
        rec(CATALOG_URL, makeCatalogHtml(CATALOG_URL, 1, 2, [c1, c2], null)),
        rec(
          `${ORIGIN}/products/${c1.handle}`,
          makeDetailHtml({ ...c1, vin: "1G4ZP5SS8HU100001", inStock: true }),
        ),
        rec(
          `${ORIGIN}/products/${c2.handle}`,
          makeDetailHtml({ ...c2, vin: "1HGCV1F34JA100002", inStock: false }),
        ),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: ALSHNED_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(1);
    expect(res.vehicles[0]?.vehicle).toMatchObject({
      source: "alshned",
      locationCode: "bristol",
      make: "Buick",
      model: "LaCrosse Black",
      engine: "3.6L V6",
      transmission: "Automatic",
    });

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    }
  });

  test("uses bot UA profile, protects live prior car via valid JSON-LD VIN when visible VIN and SKU break, and enforces the 10% cap", async () => {
    const firstReq = ALSHNED_SOURCE.start().pages[0];
    expect(firstReq?.userAgentProfile).toBe("bot");
    expect(firstReq?.extraHeaders).toBeUndefined();

    const makeCards = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        handle: `donor-vehicle-2018-honda-accord-${idx + 1}`,
        title: `Donor vehicle 2018 Honda Accord ${idx + 1}`,
        vendor: "Honda",
      }));

    // 10 donors: 9 valid + 1 broken visible VIN + missing SKU but valid JSON-LD VIN (10% is at the cap).
    const cards10 = makeCards(10);
    const protectedVin = "1G4ZP5SS8HU100001";

    const priorLiveCar: CensusVehicle = {
      source: "alshned",
      vin: protectedVin,
      year: 2018,
      make: "Honda",
      model: "Accord 10",
      color: "Black",
      stockNumber: null,
      imageUrl: null,
      availableDate: null,
      locationCode: "bristol",
      locationName: "Alshned Auto Parts - Bristol",
      locationCity: "Bristol",
      state: "Pennsylvania",
      stateAbbr: "PA",
      lat: 40.120438479353,
      lng: -74.856847323102,
      section: null,
      row: null,
      space: null,
      detailsUrl: `${ORIGIN}/products/${cards10[9]?.handle ?? ""}`,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    const protectedRun = await Effect.runPromise(
      replayRecordedRun({
        definition: ALSHNED_SOURCE,
        priorState: {
          priorCountsByYard: new Map([["bristol", 10]]),
          priorVehiclesByYard: new Map([["bristol", [priorLiveCar]]]),
        },
        recording: {
          source: "alshned",
          day: DAY,
          runId: "alshned-json-vin-protect",
          pages: [
            rec(CONTACT_URL, makeContactHtml()),
            rec(CATALOG_URL, makeCatalogHtml(CATALOG_URL, 1, 10, cards10, null)),
            ...cards10.map((c, idx) =>
              rec(
                `${ORIGIN}/products/${c.handle}`,
                idx === 9
                  ? makeDetailHtml({
                      ...c,
                      vin: "BROKEN-VIN",
                      jsonVin: protectedVin,
                      stock: null,
                    })
                  : makeDetailHtml({
                      ...c,
                      vin: `1HGCV1F34JA${String(100000 + idx)}`,
                    }),
              ),
            ),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(protectedRun.finalOutcome)).toBe(true);
    expect(protectedRun.vehicles).toHaveLength(9);

    if (ChunkRunOutcome.$is("Complete")(protectedRun.finalOutcome)) {
      const outcome = protectedRun.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
        expect(outcome.keptVehicles.map((k) => k.vin)).toContain(protectedVin);
      }
    }

    // 2 broken out of 10 (20% > 10% cap) must hold the yard immediately.
    const heldRun = await Effect.runPromise(
      replayRecordedRun({
        definition: ALSHNED_SOURCE,
        recording: {
          source: "alshned",
          day: DAY,
          runId: "alshned-over-10pct",
          pages: [
            rec(CONTACT_URL, makeContactHtml()),
            rec(CATALOG_URL, makeCatalogHtml(CATALOG_URL, 1, 10, cards10, null)),
            ...cards10.map((c, idx) =>
              rec(
                `${ORIGIN}/products/${c.handle}`,
                idx >= 8
                  ? makeDetailHtml({ ...c, vin: "BROKEN-VIN", jsonVin: "BROKEN-VIN" })
                  : makeDetailHtml({ ...c, vin: `1HGCV1F34JA${String(200000 + idx)}` }),
              ),
            ),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(heldRun.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(heldRun.finalOutcome)) {
      const outcome = heldRun.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("unreadable-slice-cap-exceeded");
        expect(outcome.detail).toContain("> 10%");
      }
    }
  });
});
