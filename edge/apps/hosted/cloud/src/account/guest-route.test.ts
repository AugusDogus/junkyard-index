import { AuthPage } from "@junkyard-index/hosted-cloud-web/auth-page";
import { expect, test } from "bun:test";
import { protectedRoute, sessionCookie } from "./guest-route.ts";

const route = (path: string) => protectedRoute(new URL(path, "https://junkyardindex.com"));

test("preserves the protected destination the buyer selected and routes legacy Lite links to Full with notice flag", () => {
  expect(route("/subscribe?tier=lite&interval=annual")?.returnTo).toBe(
    "/subscribe?tier=full&interval=annual&from=lite",
  );
  expect(route("/subscribe?plan=lite")?.returnTo).toBe(
    "/subscribe?tier=full&interval=monthly&from=lite",
  );
  expect(route("/subscribe?tier=full&interval=annual&from=lite")?.returnTo).toBe(
    "/subscribe?tier=full&interval=annual&from=lite",
  );
  expect(route("/subscribe?tier=lite&tier=lite&interval=weekly")?.returnTo).toBe(
    "/subscribe?tier=full&interval=monthly",
  );
  expect(route("/settings/billing?plan=A%2BB&ref=q")?.returnTo).toBe(
    "/settings/billing?plan=A%2BB&ref=q",
  );
  expect(route("/settings?continue=\\example.invalid")?.returnTo).toBe("/search");
  expect(route("/saved-searches/one%2ftwo/edit?discard=1")?.returnTo).toBe(
    "/saved-searches/one%2Ftwo/edit",
  );
  expect(route("/saved-searches/%zz/edit")).toBeNull();
  expect(route("/settings/unknown")).toBeNull();
});

test("preserves validated checkout returnTo through guest /subscribe redirects and discards unsafe values", () => {
  const withSearch = route(
    "/subscribe?tier=full&interval=annual&returnTo=%2Fsearch%3Fq%3DF-150",
  )?.returnTo;

  expect(withSearch).toBe("/subscribe?tier=full&interval=annual&returnTo=%2Fsearch%3Fq%3DF-150");
  expect(AuthPage.returnTo("?returnTo=" + encodeURIComponent(withSearch ?? ""))).toBe(
    "/subscribe?tier=full&interval=annual&returnTo=%2Fsearch%3Fq%3DF-150",
  );

  expect(
    route("/subscribe?tier=lite&interval=annual&returnTo=%2Fbounties%3Faction%3Dpost")?.returnTo,
  ).toBe("/subscribe?tier=full&interval=annual&from=lite&returnTo=%2Fbounties%3Faction%3Dpost");

  for (const unsafe of [
    "/subscribe?tier=full&interval=annual&returnTo=https%3A%2F%2Fevil.example%2Fsearch",
    "/subscribe?tier=full&interval=annual&returnTo=%2F%2Fevil.example%2Fsearch",
    "/subscribe?tier=full&interval=annual&returnTo=%2Fauth%2Fsign-in",
    "/subscribe?tier=full&interval=annual&returnTo=%2Fsearch&returnTo=%2Fbounties",
  ]) {
    expect(route(unsafe)?.returnTo).toBe("/subscribe?tier=full&interval=annual");
  }
});

test("only forwards one secure legacy session cookie", () => {
  const cookie = "__Secure-better-auth.session_token=signed";
  expect(sessionCookie("tracking=private; " + cookie)).toBe(cookie);
  expect(sessionCookie(cookie + "; " + cookie)).toBeUndefined();
  expect(sessionCookie("better-auth.session_token=untrusted")).toBeUndefined();
  expect(sessionCookie("__Secure-better-auth.session_data=cache")).toBeUndefined();
});
