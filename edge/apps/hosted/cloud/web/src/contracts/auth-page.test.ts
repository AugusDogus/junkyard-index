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
