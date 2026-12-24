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

test("only forwards one secure legacy session cookie", () => {
  const cookie = "__Secure-better-auth.session_token=signed";
  expect(sessionCookie("tracking=private; " + cookie)).toBe(cookie);
  expect(sessionCookie(cookie + "; " + cookie)).toBeUndefined();
  expect(sessionCookie("better-auth.session_token=untrusted")).toBeUndefined();
  expect(sessionCookie("__Secure-better-auth.session_data=cache")).toBeUndefined();
});
