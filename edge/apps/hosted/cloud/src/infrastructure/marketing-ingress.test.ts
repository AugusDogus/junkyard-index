import { openGraphImagePath, socialCardPath } from "@junkyard-index/marketing/social-card";
import { expect, test } from "bun:test";
import { Stage } from "alchemy/Stage";
import { ConfigProvider, Effect, Schema } from "effect";
import { ingressBindings } from "../../alchemy.ingress.ts";
import {
  buyerCacheControl,
  clearLegacyExperimentCookie,
  hasLegacyExperimentCookie,
  isBuyerRead,
  isRestorableGuestPage,
  readStage,
  RehearsalOrigin,
} from "./marketing-ingress.ts";

const verification = "https://read-check.junkyardindex.com";
const release = "https://junkyardindex.com";

const config = (stage: string, extra: Record<string, string> = {}) =>
  Effect.runPromise(
    ingressBindings.pipe(
      Effect.provideService(Stage, stage),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ JUNKYARD_VERIFICATION_READ_ORIGIN: verification, ...extra }),
        ),
      ),
    ),
  );

test("only the configured release origin serves buyer reads", async () => {
  expect(await config("parallel")).toEqual({});
  expect(await config("verification")).toEqual({ JUNKYARD_READ_INGRESS: verification });
  expect(await config("production")).toEqual({ JUNKYARD_READ_INGRESS: "production" });
  expect(await config("pr-942")).toEqual({ JUNKYARD_READ_INGRESS: "preview" });
  expect(await config("pr-942", { JUNKYARD_PREVIEW_WRITES: "true" })).toEqual({
    JUNKYARD_READ_INGRESS: "preview",
    JUNKYARD_PREVIEW_WRITES: "true",
  });
  expect(readStage(undefined, release)).toBe("private");
  expect(readStage("production", verification)).toBe("private");
  expect(readStage("production", release)).toBe("production");
  expect(
    readStage("preview", "https://junkyard-index-rewrite-marketing-pr-942.augusdogus.workers.dev"),
  ).toBe("verification");
  expect(readStage("preview", release)).toBe("private");
  expect(readStage(verification, verification)).toBe("verification");
  expect(readStage(verification, release)).toBe("private");

  for (const origin of [
    release,
    "https://www.junkyardindex.com",
    verification + "/x",
    "https://test.invalid",
    "http://read-check.junkyardindex.com",
  ])
    expect(Schema.is(RehearsalOrigin)(origin)).toBe(false);
});

test("owner and service routes stay private", () => {
  const documents = new Set(["/", "/pricing"]);

  for (const path of [
    "/mcp",
    "/search",
    "/yard-os",
    "/yard-os/demo",
    "/yard-os/manifest.webmanifest",
    "/api/yard-os/vin-decode",
    "/bounties",
    "/api/bounties",
    "/api/bounties/handoff",
    "/api/dashboard/search",
    "/api/dashboard/search-browse",
    "/api/yard-photos/ca22/images/26919/car.jpg",
    "/og/v1/make/ford.png",
    "/og/v1/model/ford/f-150.png",
    "/og/v1/yard/texas/pick-n-pull-austin.png",
    "/og/v1/bounty/550e8400-e29b-41d4-a716-446655440000/0123456789ab.png",
    "/junkyards/ohio/dayton",
    "/pricing",
  ])
    expect(isBuyerRead(path, documents)).toBe(true);

  for (const path of [
    "/api/auth/sign-up",
    "/api/contact",
    "/api/request-yard",
    "/api/pro-waitlist",
    "/api/part-pull-request",
    "/api/puller-signup",
    "/api/bounties/proof-photo",
    "/api/dashboard/saved-searches",
    "/api/unsubscribe",
    "/internal/alert-match",
    "/internal/polar/shadow",
    "/build-data/yard-shell/index.html",
  ])
    expect(isBuyerRead(path, documents)).toBe(false);
});

test("only public pages can be restored by Back, never account or invite pages", () => {
  const documents = new Set(["/pricing", "/map"]);

  for (const path of [
    "/",
    "/search",
    "/bounties",
    "/pricing",
    "/cars/honda/civic",
    "/junkyards/ohio",
  ])
    expect(isRestorableGuestPage(path, documents)).toBe(true);

  for (const path of [
    "/settings/account",
    "/auth/sign-in",
    "/subscribe",
    "/admin",
    "/for/token",
    "/yard-os",
    "/saved-searches/1/edit",
    "/unsubscribe",
  ])
    expect(isRestorableGuestPage(path, documents)).toBe(false);
});

test("only successful public build assets can be reused across buyer visits", () => {
  for (const path of [
    "/assets/search-Ab12Cd34.js",
    "/_astro/public.CeBtUAEK.css",
    socialCardPath,
  ]) {
    expect(buyerCacheControl("production", path, 200)).toBe("public, max-age=31536000, immutable");
    expect(buyerCacheControl("verification", path, 200)).toBe("private, no-store");
    expect(buyerCacheControl("private", path, 200)).toBe("private, no-store");
    expect(buyerCacheControl("production", path, 404)).toBe("private, no-store");
    expect(buyerCacheControl("production", path, 503)).toBe("private, no-store");
  }

  for (const path of [
    "/search",
    "/api/dashboard/viewer",
    "/assets/search.js",
    openGraphImagePath,
  ]) {
    expect(buyerCacheControl("production", path, 200)).toBe("private, no-store");
  }
});

test("expires legacy jyi_exp cookie only when present in the request", () => {
  expect(hasLegacyExperimentCookie(undefined)).toBe(false);
  expect(hasLegacyExperimentCookie("session=abc")).toBe(false);
  expect(hasLegacyExperimentCookie("other_jyi_exp=abc")).toBe(false);
  expect(hasLegacyExperimentCookie("jyi_exp=deadbeef")).toBe(true);
  expect(hasLegacyExperimentCookie("session=abc; jyi_exp=deadbeef")).toBe(true);
  expect(clearLegacyExperimentCookie(true)).toBe(
    "jyi_exp=; Path=/; Max-Age=0; SameSite=Lax; Secure",
  );
  expect(clearLegacyExperimentCookie(false)).toBe("jyi_exp=; Path=/; Max-Age=0; SameSite=Lax");
});
