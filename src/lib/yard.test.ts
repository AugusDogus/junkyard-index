import { describe, expect, test } from "bun:test";
import { Yard } from "./yard";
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

describe("yard metadata", () => {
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
