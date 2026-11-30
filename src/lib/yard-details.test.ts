import { describe, expect, test } from "bun:test";
import {
  appleMapsUrl,
  getYardDetails,
  googleDirectionsUrl,
} from "./yard-details";
import { Yard } from "./yard";

const inventory = {
  source: "pullapart",
  code: "13",
  name: "Montgomery",
  city: "Montgomery",
  state: "AL",
  lat: 32.3,
  lng: -86.3,
};
const metadata: Yard = {
  source: "pullapart",
  code: "10",
  name: "Pull-A-Part - Montgomery",
  operator: "Pull-A-Part",
  city: "Montgomery",
  state: "AL",
  address: "4526 Norman Bridge Rd",
  postalCode: "36105",
  lat: null,
  lng: null,
  websiteUrl: "https://www.pullapart.com/locations/alabama/montgomery/",
  phone: "334-834-5880",
  email: null,
};

describe("yard directory metadata", () => {
  test("normalizes full addresses and names on ingestion and on legacy reads", () => {
    const raw = {
      ...metadata,
      source: "row52",
      name: "KIKER'S U PULL IT",
      city: "Paso Robles",
      state: "CA",
      address: "5795 Stockdale Rd, Paso Robles, CA 93446, USA",
      postalCode: null,
    };
    const parsed = Yard.parse(raw);
    expect(parsed.success).toBe(true);
    if (!parsed.success) throw new Error(parsed.error.message);
    expect(parsed.data).toMatchObject({
      name: "Kiker's U Pull It",
      address: "5795 Stockdale Rd",
      postalCode: "93446",
    });
    const details = getYardDetails(
      { ...inventory, source: "row52" },
      parsed.data,
    );
    expect(
      new URL(googleDirectionsUrl(details)).searchParams.get("destination"),
    ).toBe("Kiker's U Pull It, 5795 Stockdale Rd, Paso Robles, CA, 93446");
    expect(
      getYardDetails(
        { ...inventory, source: "row52" },
        { ...parsed.data, address: raw.address, postalCode: null },
      ),
    ).toMatchObject({ address: "5795 Stockdale Rd", postalCode: "93446" });
  });
  test("uses the stored business name and contact details, with address-based directions", () => {
    const details = getYardDetails(inventory, metadata);
    expect(details.name).toBe(metadata.name);
    expect(details.website?.kind).toBe("yard");
    expect(details.website?.href ?? null).toBe(metadata.websiteUrl);
    expect(details.phone).toBe(metadata.phone);
    expect(
      new URL(googleDirectionsUrl(details)).searchParams.get("destination"),
    ).toBe(
      "Pull-A-Part - Montgomery, 4526 Norman Bridge Rd, Montgomery, AL, 36105",
    );
    expect(details.lat).toBe(inventory.lat);
  });

  test("routes to the yard in Google Maps and in Apple Maps", () => {
    const details = getYardDetails(inventory, metadata);
    const google = new URL(googleDirectionsUrl(details));
    expect(`${google.origin}${google.pathname}`).toBe(
      "https://www.google.com/maps/dir/",
    );
    expect(google.searchParams.get("api")).toBe("1");
    expect(google.searchParams.get("destination")).toBe(
      "Pull-A-Part - Montgomery, 4526 Norman Bridge Rd, Montgomery, AL, 36105",
    );
    const apple = new URL(appleMapsUrl(details));
    expect(`${apple.origin}${apple.pathname}`).toBe("https://maps.apple.com/");
    expect(apple.searchParams.get("daddr")).toBe(
      "4526 Norman Bridge Rd, Montgomery, AL, 36105",
    );
    expect(apple.searchParams.get("q")).toBe("Pull-A-Part - Montgomery");
  });

  test("routes to the yard by name and city when its street is unknown", () => {
    const yard = {
      name: "Kiker's U Pull It",
      address: null,
      city: "Paso Robles",
      state: "CA",
    };
    expect(
      new URL(googleDirectionsUrl(yard)).searchParams.get("destination"),
    ).toBe("Kiker's U Pull It, Paso Robles, CA");
    const apple = new URL(appleMapsUrl(yard));
    expect(apple.searchParams.get("daddr")).toBe(
      "Kiker's U Pull It, Paso Robles, CA",
    );
    expect(apple.searchParams.get("q")).toBe("Kiker's U Pull It");
  });

  test("prefers yard coordinates over inventory ZIP centroids", () => {
    const details = getYardDetails(inventory, {
      ...metadata,
      lat: 32.32,
      lng: -86.31,
    });
    expect([details.lat, details.lng]).toEqual([32.32, -86.31]);
  });

  test("keeps legacy inventory usable without fabricating contact details", () => {
    const details = getYardDetails(inventory, null);
    expect(details.name).toBe("Pull-A-Part / U-Pull-&-Pay - Montgomery");
    expect(details.website).toEqual({
      kind: "provider",
      href: "https://www.pullapart.com/locations/",
    });
    expect(details.phone).toBeNull();
    expect(details.email).toBeNull();
    expect(
      getYardDetails(
        { ...inventory, source: "row52", name: "Kiker's U Pull It" },
        null,
      ).name,
    ).toBe("Kiker's U Pull It");
    expect(
      getYardDetails(
        { ...inventory, source: "pyp", name: "Pick Your Part - Sun Valley" },
        null,
      ).name,
    ).toBe("Pick Your Part - Sun Valley");
  });

  test("does not publish shared homepages, aggregator pages, or unsafe URLs", () => {
    for (const websiteUrl of [
      "https://www.pullapart.com/",
      "https://www.pyp.com/",
      "https://gopullit.com/",
      "https://upullitne.com/",
      "https://row52.com/Vehicle/123",
      "https://autorecycler.io/details/123",
      "javascript:alert(1)",
      "https://user:password@yard.example/",
    ]) {
      expect(Yard.website(websiteUrl)).toBeNull();
    }
  });

  test("supports a website dedicated to a single yard", () => {
    expect(Yard.website("https://upullitdavie.com/")).toBe(
      "https://upullitdavie.com/",
    );
  });

  test("validates identity, coordinates, and email at the ingestion boundary", () => {
    expect(Yard.parse(metadata).success).toBe(true);
    for (const invalid of [
      { code: "" },
      { source: "unknown" },
      { lat: 95, lng: 10 },
      { lat: 30, lng: null },
      { email: "bad\r\nBcc: somebody" },
    ]) {
      expect(Yard.parse({ ...metadata, ...invalid }).success).toBe(false);
    }
  });
});
