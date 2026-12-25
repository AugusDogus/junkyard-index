import { expect, test } from "bun:test";
import { resolveBillingReturnLocation } from "./subscriptions/billing-return.ts";

const UNSAFE_TARGETS = [
  "https://evil.example/phish",
  "//evil.example",
  "//evil.example/search",
  "/\\evil.example",
  "%2F%2Fevil.example",
  "%2f%5cevil.example",
  "javascript:alert(1)",
  "javascript%3Aalert(1)",
  "/auth/sign-in",
  "/api/dashboard/settings",
] as const;

test("billing-return rejects off-site, encoded, and javascript: returnTo values while signed in and signed out", () => {
  for (const bad of UNSAFE_TARGETS) {
    // Signed-in paid subscriber falls back safely to /settings/searches?checkout=success
    expect(resolveBillingReturnLocation(true, bad)).toBe("/settings/searches?checkout=success");

    // Signed-in unpaid user falls back safely to /settings/searches
    expect(resolveBillingReturnLocation(false, bad)).toBe("/settings/searches");

    // Signed-out user redirects to sign-in with bare /api/dashboard/billing-return
    expect(resolveBillingReturnLocation(null, bad)).toBe(
      "/auth/sign-in?returnTo=%2Fapi%2Fdashboard%2Fbilling-return",
    );
  }
});

test("billing-return preserves multi-filter search URLs containing & while signed in", () => {
  const complex =
    "/search?q=B%26M+Shifter&minYear=2004&maxYear=2008&radius=50&sort=distance&makes%5B%5D=Honda&states%5B%5D=TX";

  const signedInDest = resolveBillingReturnLocation(true, complex);
  const parsed = new URL(signedInDest, "https://junkyardindex.com");

  expect(parsed.origin).toBe("https://junkyardindex.com");
  expect(parsed.pathname).toBe("/search");
  expect(parsed.searchParams.get("q")).toBe("B&M Shifter");
  expect(parsed.searchParams.get("minYear")).toBe("2004");
  expect(parsed.searchParams.get("maxYear")).toBe("2008");
  expect(parsed.searchParams.get("radius")).toBe("50");
  expect(parsed.searchParams.get("sort")).toBe("distance");
  expect(parsed.searchParams.getAll("makes[]")).toEqual(["Honda"]);
  expect(parsed.searchParams.getAll("states[]")).toEqual(["TX"]);
  expect(parsed.searchParams.has("saveSearch")).toBe(false);
  expect(parsed.searchParams.get("subscription")).toBe("success");
});
