import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { assessHollanderRow } from "./vehicle.ts";
import { parseHollanderRoster } from "./roster.ts";
import {
  HOLLANDER_YARDS,
  hollanderDestination,
  hollanderPageCount,
  usesHollanderPaging,
} from "./yards.ts";
import { hollanderPhoto } from "./photo.ts";
import { hollanderVin } from "./vin.ts";

const yard = HOLLANDER_YARDS[0];
const vin = "00000000200000001";
const photo = "https://d1vnbry5hm94g5.cloudfront.net/A/2/3/4/506-T.jpg";
const route = "/VehicleDealerShowParts/" + yard.tenant + "/31";

const card = (heading: string) =>
  `<html><a class="hpdcLogo">${yard.logo}</a><p>Showing 1 Vehicles in Inventory</p><div class="individualPartHolder"><span>&#39;17 ${heading}</span><li>VIN ${vin}</li><li>Stock# XYZ</li><a href="${route}">parts</a><img src="${photo}"></div></html>`;

const read = (html: string) => Effect.runSync(parseHollanderRoster(yard, html));

describe("Hollander Stores native inventory", () => {
  test("keeps every configured physical yard, admission floor and card route", () => {
    expect(HOLLANDER_YARDS).toHaveLength(63);
    expect(new Set(HOLLANDER_YARDS.map((item) => item.code)).size).toBe(63);
    expect(HOLLANDER_YARDS.reduce((sum, item) => sum + item.minimum, 0)).toBe(25359);
    expect(HOLLANDER_YARDS.filter(usesHollanderPaging)).toHaveLength(0);
    expect(hollanderPageCount(yard, 24900)).toBe(1);
  });
  test("identifies its tenant, year, make alias, donor destination and canonical photo", () => {
    const row = read(card("ALFA-ROMEO Giulia")).rows[0];

    if (!row) throw new Error("Synthetic roster lost its donor.");
    expect(row).toEqual({
      displayYear: "'17",
      make: "ALFA-ROMEO",
      model: "Giulia",
      stock: "XYZ",
      vin,
      url: new URL(route, yard.websiteUrl).href,
      imageUrl: photo,
    });
    const outcome = assessHollanderRow(yard, row, "Ford", 2026, false);
    expect(outcome.kind).toBe("accepted");

    if (outcome.kind !== "accepted") throw new Error("Expected an accepted observation.");
    expect(outcome.vehicle).toMatchObject({
      year: 2017,
      make: "Alfa Romeo",
      vin,
      stockNumber: "XYZ",
      state: "Vermont",
      locationCode: yard.code,
      detailsUrl: row.url,
      partsUrl: row.url,
    });
    expect(Object.keys(outcome.vehicle)).toHaveLength(25);
    expect(outcome.warning).toContain("published make retained");
  });
  test("distinguishes missing make, unrecognized make and conflicting VIN", () => {
    const blank = read(card(" ZX6")).rows[0],
      unknown = read(card("Unrecognized ZX6")).rows[0];

    if (!blank || !unknown) throw new Error("Missing synthetic row.");
    expect(blank.make).toBeNull();
    expect(blank.model).toBe("ZX6");
    expect(unknown.model).toBe("");
    expect(assessHollanderRow(yard, blank, "Ford", 2026, false).kind).toBe("accepted");
    expect(assessHollanderRow(yard, unknown, "Ford", 2026, false).kind).toBe("rejected");
    expect(assessHollanderRow(yard, blank, "Ford", 2026, true)).toMatchObject({
      kind: "rejected",
      identity: vin,
    });
    expect(hollanderVin(vin)).toBe(vin);
    expect(hollanderVin("00000000000000001")).toBeNull();
    expect(hollanderVin("OLD123")).toBeNull();
  });
  test("rejects partial documents, foreign tenant links, duplicate claims and unqualified photos", () => {
    const html = card("Ford Focus");

    for (const invalid of [
      html.replace("</html>", ""),
      html.replace(route, "/VehicleDealerShowParts/999999/1"),
      html.replace("Showing 1", "Showing 2"),
      html.replace("Stock# XYZ", "VIN duplicate"),
      html.replace(yard.logo, "someone else"),
      html.replace("Focus", "Focus &bogus;"),
    ]) {
      expect(() => read(invalid)).toThrow();
    }

    const url = new URL(route, yard.websiteUrl);

    for (const raw of [
      url.href + "?x=1",
      url.href + "#part",
      url.href.replace("https://", "https://name@"),
    ])
      expect(hollanderDestination(raw, yard)).toBe(false);
    expect(hollanderPhoto(photo + "?x=1")).toBeNull();
    expect(hollanderPhoto(photo.replace("506", "LOGO"))).toBeNull();
  });
});
