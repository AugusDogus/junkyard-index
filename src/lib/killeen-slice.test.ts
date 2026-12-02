import { describe, expect, test } from "bun:test";
import {
  killeenDocument,
  matchesKilleenNearby,
  matchesKilleenPublication,
} from "./killeen-slice";

const path = "/junkyards/texas/195-used-auto-parts-killeen";
const request = (suffix = "", init?: RequestInit) =>
  new Request(`https://junkyardindex.com${path}${suffix}`, init);

describe("Killeen guest document routing", () => {
  test("only handles the two canonical inventory documents", () => {
    expect(killeenDocument(request())).toEqual({
      page: "first",
      method: "GET",
    });
    expect(killeenDocument(request("/page/2", { method: "HEAD" }))).toEqual({
      page: "second",
      method: "HEAD",
    });
    for (const suffix of [
      "/page/1",
      "/page/3",
      "/make/ford",
      "/",
      "?filter=ford",
      "?_rsc=1",
    ]) {
      expect(killeenDocument(request(suffix))).toBeNull();
    }
  });

  test("preserves sessions, Next Router traffic, and non-document requests", () => {
    for (const cookie of [
      "better-auth.session_token",
      "__Secure-better-auth.session_token",
      "better-auth-session_token",
      "__Secure-better-auth-session_token",
    ]) {
      expect(
        killeenDocument(
          request("", { headers: { cookie: `${cookie}=fixture` } }),
        ),
      ).toBeNull();
    }
    for (const key of [
      "rsc",
      "next-router-prefetch",
      "next-router-segment-prefetch",
      "next-url",
      "next-action",
    ]) {
      expect(
        killeenDocument(request("", { headers: { [key]: "1" } })),
      ).toBeNull();
    }
    expect(killeenDocument(request("", { method: "POST" }))).toBeNull();
    expect(
      killeenDocument(request("", { headers: { accept: "application/json" } })),
    ).toBeNull();
    expect(
      killeenDocument(
        request("", { headers: { cookie: "theme=dark", accept: "text/html" } }),
      ),
    ).not.toBeNull();
  });
});

describe("Killeen accepted inventory fence", () => {
  const expected = {
    count: 1531,
    yardPublishedAt: 1796207525715,
    checkedAt: 1796207525715,
    sourcePublishedAt: 1796207567581,
    summaryHash: "1531:fixture",
  };
  const now = expected.sourcePublishedAt + 1000;
  const ends = Date.UTC(2026, 11, 4) + 1;

  test("only serves the current fresh, archived public inventory", () => {
    expect(matchesKilleenPublication(expected, expected, now, ends)).toBe(true);
    expect(matchesKilleenPublication(expected, null, now, ends)).toBe(false);
    expect(
      matchesKilleenPublication(
        expected,
        expected,
        now + 36 * 3600 * 1000,
        ends,
      ),
    ).toBe(false);
    expect(
      matchesKilleenPublication(
        expected,
        expected,
        expected.sourcePublishedAt - 1,
        ends,
      ),
    ).toBe(false);
  });

  test("the 27 recent arrivals survive midnight and expire at the recorded rolling boundary", () => {
    const midnight = Date.UTC(2026, 11, 3);
    expect(
      matchesKilleenPublication(expected, expected, midnight - 1, ends),
    ).toBe(true);
    expect(matchesKilleenPublication(expected, expected, midnight, ends)).toBe(
      true,
    );
    expect(
      matchesKilleenPublication(expected, expected, midnight, midnight),
    ).toBe(false);
  });

  test("falls back as soon as a new acceptance, check, or departure is visible", () => {
    for (const current of [
      { ...expected, yardPublishedAt: expected.yardPublishedAt + 1 },
      { ...expected, sourcePublishedAt: expected.sourcePublishedAt + 1 },
      { ...expected, checkedAt: expected.checkedAt + 1 },
      { ...expected, count: 1530 },
      { ...expected, summaryHash: "1531:changed" },
    ]) {
      expect(matchesKilleenPublication(expected, current, now, ends)).toBe(
        false,
      );
    }
  });
});

test("a changed, removed, hidden or newly nearest yard invalidates the same Killeen publication", () => {
  const original = {
    href: "/junkyards/texas/belton",
    name: "Belton",
    city: "Belton",
    state: "TX",
    count: 2319,
    miles: 14.146,
  };
  const other = {
    ...original,
    href: "/junkyards/texas/holland",
    name: "Holland",
    city: "Holland",
    count: 1113,
    miles: 23.647,
  };
  const expected = [original, other];
  expect(matchesKilleenNearby(expected, expected)).toBe(true);
  expect(
    matchesKilleenNearby(expected, [{ ...original, miles: 14.4 }, other]),
  ).toBe(true);
  expect(
    matchesKilleenNearby(expected, [{ ...original, count: 2300 }, other]),
  ).toBe(false);
  expect(matchesKilleenNearby(expected, [other])).toBe(false);
  expect(
    matchesKilleenNearby(expected, [
      { ...original, href: "/junkyards/texas/new", miles: 5 },
      other,
    ]),
  ).toBe(false);
  expect(matchesKilleenNearby(expected, [other, original])).toBe(false);
});
