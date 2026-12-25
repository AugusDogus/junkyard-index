import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { Row52LocationSchema } from "./row52-connector";
import { decodePypLocations, parsePypInventoryPageHtml } from "./pyp-api";

describe("provider decoder regressions", () => {
  test("accepts null Row52 webUrl", () => {
    const decodeLocation = Schema.decodeUnknownSync(Row52LocationSchema);

    const location = decodeLocation({
      id: 30,
      accountId: "acct-30",
      name: "Example Yard 30",
      code: "EX30",
      address1: "30 Main St",
      address2: null,
      city: "Tulsa",
      zipCode: "74101",
      stateId: 1,
      phone: null,
      hours: "9-5",
      latitude: 36.154,
      longitude: -95.993,
      isActive: true,
      isVisible: true,
      isParticipating: true,
      webUrl: null,
      logoUrl: null,
      partsPricingUrl: null,
      state: {
        id: 1,
        name: "Oklahoma",
        abbreviation: "OK",
        countryId: 1,
      },
    });

    expect(location.webUrl).toBeNull();
  });

  test("accepts missing or null optional fields on PYP vehicle cards", () => {
    const encodeAttr = (value: unknown) =>
      JSON.stringify(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;");
    const html = `
      <div id="yard-vehicle-results">
        <div class="yard-vehicle-inventory__grid" data-vehicle-grid>
          <article class="vehicle-card" data-vehicle="${encodeAttr({
            title: "2020 HONDA CIVIC",
            vin: "2HGFC2F84LH554430",
            color: null,
            section: null,
            row: undefined,
            space: null,
            stockNumber: "1229-1",
            availableDate: "12/21/2026",
            url: "https://www.pyp.com/yard-inventory/155-roberts-road/2020-honda-civic/2HGFC2F84LH554430",
          })}">
            <a href="/yard-inventory/find-parts/155-roberts-road?year=2020&amp;make=HONDA&amp;model=CIVIC">Find Parts</a>
          </article>
        </div>
      </div>
    `;
    const page = parsePypInventoryPageHtml(html, {
      storeCode: "1229",
      slug: "155-roberts-road",
      pageNumber: 1,
    });

    expect(page.vehicles).toHaveLength(1);
    expect(page.vehicles[0]).toMatchObject({
      yardCode: "1229",
      vin: "2HGFC2F84LH554430",
      year: "2020",
      make: "HONDA",
      model: "CIVIC",
      color: "",
      section: "",
      row: "",
      space: "",
      images: [],
    });
    expect(page.hasNextPage).toBe(false);
  });

  test("decodes PYP /api/locations including spaces in Chattanooga slug", () => {
    const decoded = decodePypLocations([
      {
        gyant_iid: "1217",
        gyant_id: 484,
        public_name: "Chattanooga",
        slug: "400 Workman Road",
        address: "400 Workman Road",
        city: "Chattanooga",
        state: "TN",
        postal_code: "37407",
        latitude: 35.01,
        longitude: -85.3,
        phone: "(800) 962-2277",
        dba: "1217 PICK YOUR PART - CHATTANOOGA",
      },
    ]);

    expect(decoded).toHaveLength(1);
    expect(decoded[0]).toMatchObject({
      locationCode: "1217",
      name: "Pick Your Part - Chattanooga",
      slug: "400 Workman Road",
      encodedSlug: "400%20Workman%20Road",
      locationPageURL: "/locations/tn/chattanooga/400%20Workman%20Road",
      urls: {
        inventory: "/yard-inventory/400%20Workman%20Road",
        prices: "/yard-inventory/prices/400%20Workman%20Road",
        parts: "/yard-inventory/find-parts/400%20Workman%20Road",
      },
    });
  });

  test("accepts explicit empty-location status on page 1 and rejects empty page 2", () => {
    const emptyHtml = `
      <div id="yard-vehicle-results">
        <div class="yard-vehicle-inventory__status">
          No vehicle inventory available for this location.
        </div>
      </div>
    `;
    const page1 = parsePypInventoryPageHtml(emptyHtml, {
      storeCode: "1286",
      slug: "1286-pick-your-part-oceanside",
      pageNumber: 1,
    });
    expect(page1.emptyLocation).toBe(true);
    expect(page1.vehicles).toEqual([]);
    expect(page1.hasNextPage).toBe(false);

    expect(() =>
      parsePypInventoryPageHtml(emptyHtml, {
        storeCode: "1286",
        slug: "1286-pick-your-part-oceanside",
        pageNumber: 2,
      }),
    ).toThrow("zero vehicle cards");
  });

  test("rejects cross-store card URLs and mismatched data-next-page links", () => {
    const wrongCardHtml = `
      <div id="yard-vehicle-results">
        <article class="vehicle-card" data-vehicle="{&quot;title&quot;:&quot;2020 HONDA CIVIC&quot;,&quot;vin&quot;:&quot;2HGFC2F84LH554430&quot;,&quot;url&quot;:&quot;https://www.pyp.com/yard-inventory/other-slug/2020-honda-civic/2HGFC2F84LH554430&quot;}"></article>
      </div>
    `;
    expect(() =>
      parsePypInventoryPageHtml(wrongCardHtml, {
        storeCode: "1265",
        slug: "1235-s-beach-boulevard",
        pageNumber: 1,
      }),
    ).toThrow("does not match expected slug");

    const wrongNextHtml = `
      <div id="yard-vehicle-results">
        <article class="vehicle-card" data-vehicle="{&quot;title&quot;:&quot;2020 HONDA CIVIC&quot;,&quot;vin&quot;:&quot;2HGFC2F84LH554430&quot;,&quot;url&quot;:&quot;https://www.pyp.com/yard-inventory/1235-s-beach-boulevard/2020-honda-civic/2HGFC2F84LH554430&quot;}"></article>
        <a href="/yard-inventory/1235-s-beach-boulevard?page=1" data-next-page>More vehicles</a>
      </div>
    `;
    expect(() =>
      parsePypInventoryPageHtml(wrongNextHtml, {
        storeCode: "1265",
        slug: "1235-s-beach-boulevard",
        pageNumber: 1,
      }),
    ).toThrow("does not match expected next page 2");
  });
});
