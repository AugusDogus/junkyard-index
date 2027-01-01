import { expect, test } from "bun:test";
import { AuthPage } from "./auth-page.ts";

test("preserves the encoded inventory and plan destinations production links use", () => {
  for (const destination of [
    "/search?q=Ford%20F150",
    "/subscribe?tier=lite&interval=annual",
    "/settings#alerts",
  ]) {
    const link = new URL(AuthPage.href("sign-up", destination), AuthPage.site);

    expect(AuthPage.returnTo(link.search)).toBe(destination);
    expect(
      AuthPage.returnTo("?returnTo=" + encodeURIComponent(encodeURIComponent(destination))),
    ).toBe(destination);
  }
});

test("discards destinations outside the site, including URL-normalized paths", () => {
  for (const bad of [
    "https://other.example/",
    "//other.example/",
    "/a/..//other.example/",
    "/%2e%2e//other.example/",
    "/\\other.example/",
    "/ \n/other.example/",
    "%2f%zz",
  ]) {
    expect(AuthPage.returnTo("?returnTo=" + encodeURIComponent(bad))).toBe("/search");
  }

  expect(AuthPage.handoff("sign-in", "?email=private&returnTo=//other.example")).toBe(
    "https://junkyardindex.com/auth/sign-in?returnTo=%2Fsearch",
  );
  expect(AuthPage.handoff("reset-password", "?extra=private&token=a%2Bb")).toBe(
    "https://junkyardindex.com/auth/reset-password?token=a%2Bb",
  );
});

test("recognizes the four production forms and the catch-all fallback", () => {
  for (const page of ["sign-in", "sign-up", "forgot-password", "reset-password"] as const)
    expect(AuthPage.fromPath("/auth/" + page)).toBe(page);

  expect(AuthPage.fromPath("/auth/other/path")).toBe("sign-in");
  expect(AuthPage.fromPath("/api/auth/sign-in/email")).toBeNull();
});

test("only accepts the Discord authorization destination from the credential service", () => {
  const valid = "https://discord.com/api/oauth2/authorize?client_id=42";
  expect(AuthPage.discordAuthorization(valid)).toBe(valid);

  for (const input of [
    undefined,
    "",
    "invalid",
    "/api/oauth2/authorize",
    "http://discord.com/api/oauth2/authorize",
    "https://user@discord.com/api/oauth2/authorize",
    "https://discord.com.example.org/api/oauth2/authorize",
    "https://discord.com/api/other",
  ]) {
    expect(AuthPage.discordAuthorization(input)).toBeNull();
  }
});

test("safeCheckoutReturn and postCheckoutDestination preserve same-site search, yard, car, bounty, and edit paths and fall back safely", () => {
  expect(
    AuthPage.postCheckoutDestination(
      "/search?q=2006+Toyota+Tundra&radius=50&sort=distance&advanced=1",
    ),
  ).toBe("/search?q=2006+Toyota+Tundra&radius=50&sort=distance&subscription=success");

  for (const bareSearch of [
    "/search",
    "/search?sort=distance",
    "/search?yardTypes%5B%5D=all",
    "/search?yardTypes%5B%5D=self_service&sort=year-desc&arrivalWindow=7d",
    "/search?advanced=1",
  ]) {
    const dest = new URL(AuthPage.postCheckoutDestination(bareSearch), AuthPage.site);
    expect(dest.pathname).toBe("/search");
    expect(dest.searchParams.has("saveSearch")).toBe(false);
    expect(dest.searchParams.get("focus")).toBe("search");
    expect(dest.searchParams.get("subscription")).toBe("success");
  }

  for (const targetedSearch of [
    "/search?minYear=2006",
    "/search?radius=50",
    "/search?makes%5B%5D=Honda",
    "/search?yards%5B%5D=PICK-n-PULL+San+Antonio&sources%5B%5D=picknpullsa&yardTypes%5B%5D=all",
    "/search?q=Chevrolet&yards%5B%5D=Stricker+Auto+Parts&sources%5B%5D=hollanderstores&yardTypes%5B%5D=all",
    "/search?q=YV4C*85**********",
  ]) {
    const dest = new URL(AuthPage.postCheckoutDestination(targetedSearch), AuthPage.site);
    expect(dest.searchParams.has("saveSearch")).toBe(false);
    expect(dest.searchParams.has("focus")).toBe(false);
    expect(dest.searchParams.get("subscription")).toBe("success");
  }

  expect(AuthPage.postCheckoutDestination("/cars/honda/civic")).toBe(
    "/search?q=Honda+Civic&subscription=success",
  );

  expect(AuthPage.postCheckoutDestination("/junkyards/texas/lkq-austin")).toBe(
    "/search?q=Lkq+Austin&subscription=success",
  );

  expect(AuthPage.postCheckoutDestination("/saved-searches/ss_9/edit")).toBe(
    "/saved-searches/ss_9/edit?focus=alerts&subscription=success",
  );

  expect(AuthPage.postCheckoutDestination("/bounties?action=post&make=BMW")).toBe(
    "/bounties?action=post&make=BMW&subscription=success",
  );

  for (const bad of [
    null,
    undefined,
    "",
    "https://evil.example/search",
    "//evil.example/search",
    "//evil.example",
    "/\\evil.example",
    "%2F%2Fevil.example",
    "%2f%5cevil.example",
    "javascript:alert(1)",
    "javascript%3Aalert(1)",
    "/auth/sign-in",
    "/api/dashboard/billing-return",
    "/search?" + "x".repeat(600),
  ]) {
    expect(AuthPage.safeCheckoutReturn(bad)).toBeNull();
    expect(AuthPage.postCheckoutDestination(bad)).toBe("/settings/searches?checkout=success");
  }

  const complexSearch =
    "/search?q=B%26M+Shifter&minYear=2004&maxYear=2008&radius=50&sort=distance&makes%5B%5D=Honda&states%5B%5D=TX";

  expect(AuthPage.safeCheckoutReturn(complexSearch)).toBe(complexSearch);

  const postComplex = new URL(AuthPage.postCheckoutDestination(complexSearch), AuthPage.site);
  expect(postComplex.pathname).toBe("/search");
  expect(postComplex.searchParams.get("q")).toBe("B&M Shifter");
  expect(postComplex.searchParams.get("minYear")).toBe("2004");
  expect(postComplex.searchParams.get("maxYear")).toBe("2008");
  expect(postComplex.searchParams.get("radius")).toBe("50");
  expect(postComplex.searchParams.get("sort")).toBe("distance");
  expect(postComplex.searchParams.getAll("makes[]")).toEqual(["Honda"]);
  expect(postComplex.searchParams.getAll("states[]")).toEqual(["TX"]);
  expect(postComplex.searchParams.has("saveSearch")).toBe(false);
  expect(postComplex.searchParams.get("subscription")).toBe("success");

  expect(
    AuthPage.subscribeHref({
      tier: "full",
      interval: "annual",
      returnTo: "/search?q=Honda+Civic",
    }),
  ).toBe("/subscribe?tier=full&interval=annual&returnTo=%2Fsearch%3Fq%3DHonda%2BCivic");

  expect(
    AuthPage.subscribeHref({
      tier: "full",
      interval: "annual",
      returnTo: "https://evil.example/search",
    }),
  ).toBe("/subscribe?tier=full&interval=annual");
});
