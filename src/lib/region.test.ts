import { describe, expect, test } from "bun:test";
import { Region } from "./region";
import { Slug } from "./slug";

describe("Slug.from", () => {
  test("keeps words and drops punctuation", () => {
    expect(Slug.from("Paul's - Lake Station")).toBe("pauls-lake-station");
    expect(Slug.from("U-Pull-&-Pay - Denver")).toBe("u-pull-and-pay-denver");
    expect(Slug.from("PICK-n-PULL St. Louis")).toBe("pick-n-pull-st-louis");
    expect(Slug.from("Café Autos")).toBe("cafe-autos");
  });
});

describe("Region", () => {
  test("resolves states and provinces both ways", () => {
    expect(Region.fromAbbr("ca")?.slug).toBe("california");
    expect(Region.fromAbbr("AB")).toMatchObject({
      name: "Alberta",
      country: "CA",
    });
    expect(Region.fromSlug("new-mexico")?.abbr).toBe("NM");
    expect(Region.fromAbbr("ZZ")).toBeNull();
    expect(Region.fromSlug("California")).toBeNull();
  });
});
