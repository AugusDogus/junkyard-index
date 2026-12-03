import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  permitsKilleenRead,
  permitsPricingRead,
  permitsRolloutRead,
  readKilleenGrant,
  readPricingGrant,
  readRolloutGrant,
} from "./rollout-read-grant.ts";

test("a private browser grant admits only the recorded guest requests for fifteen minutes", () => {
  const origin = "https://example.augusdogus.workers.dev";
  const issuedAt = 40_000;
  const token = "test-read";

  const grant = JSON.stringify({
    origin,
    issuedAt,
    sha256: createHash("sha256").update(token).digest("hex"),
    queries: ["", "q=audi"],
  });

  const read = (path: string, method = "GET", now = issuedAt, cookie?: string, value = grant) =>
    permitsRolloutRead(
      readRolloutGrant(value),
      new URL(path, origin),
      method,
      cookie,
      "Bearer " + token,
      now,
    );

  for (const path of [
    "/",
    "/chains",
    "/search?q=audi",
    "/api/dashboard/search?q=audi",
    "/_astro/styles.A1B2C3D4.css",
    "/assets/index-A1B2C3D4.js",
  ])
    expect(read(path, "HEAD")).toBe(true);

  for (const path of [
    "/api/contact",
    "/internal/ready",
    "/api/dashboard/saved-searches",
    "/search?q=other",
    "https://junkyardindex.com/chains",
    "/chains?other=1",
  ])
    expect(read(path)).toBe(false);
  expect(read("/search", "POST")).toBe(false);
  expect(read("/search", "GET", issuedAt, "session=example")).toBe(false);
  expect(read("/search", "GET", issuedAt - 1)).toBe(false);
  expect(read("/search", "GET", issuedAt + 900_000)).toBe(false);
  expect(read("/search", "GET", issuedAt, undefined, "{}")).toBe(false);
  expect(
    permitsRolloutRead(
      readRolloutGrant(grant),
      new URL(origin),
      "GET",
      undefined,
      "Bearer other",
      issuedAt,
    ),
  ).toBe(false);
});

test("a rollout grant can name exact map, directory and pricing pages", () => {
  const origin = "https://example.augusdogus.workers.dev";
  const token = "page-reader";

  const grant = {
    origin,
    issuedAt: 1,
    sha256: createHash("sha256").update(token).digest("hex"),
    queries: [],
  };

  const allowed = [
    "/map",
    "/pricing",
    "/cars",
    "/junkyards",
    "/chains/lkq-pick-your-part",
    "/cars/ford",
    "/junkyards/alabama",
    "/junkyards/michigan/parts-galore-detroit",
    "/cars/dodge/caravan-grand-caravan-rs",
  ];

  const read = (path: string, pages?: readonly string[]) =>
    permitsRolloutRead(
      readRolloutGrant(JSON.stringify({ ...grant, pages })),
      new URL(path, origin),
      "GET",
      undefined,
      "Bearer " + token,
      2,
    );

  for (const page of allowed) {
    expect(read(page, allowed)).toBe(true);
    expect(read(page)).toBe(false);
    expect(read(page + "?page=1", allowed)).toBe(false);
  }

  expect(read("/cars/honda", allowed)).toBe(false);

  for (const page of [
    "/internal/ready",
    "/api/contact",
    "/junkyards/alabama/yard/inventory",
    "/chains/lkq/yard",
    "/cars/ford/f-150/2020",
    "/cars/*",
    "/map/tiles",
  ]) {
    expect(read("/pricing", ["/pricing", page])).toBe(false);
  }
});

test("the document grant is limited to two cookie-free paths on the private origin", () => {
  const origin = "https://example.augusdogus.workers.dev";
  const token = "test-scoped-server-reader";
  const path = "/_internal/killeen-document";
  const time = 42;
  const until = time + 24 * 3600000;

  const grant = JSON.stringify({
    origin,
    issuedAt: time,
    expiresAt: until,
    sha256: createHash("sha256").update(token).digest("hex"),
  });

  const read = (
    target: string,
    {
      method = "GET",
      now = time,
      cookie,
      authorization = "Bearer " + token,
      configuration = grant,
    }: {
      method?: string;
      now?: number;
      cookie?: string;
      authorization?: string;
      configuration?: string;
    } = {},
  ) =>
    permitsKilleenRead(
      readKilleenGrant(configuration),
      new URL(target, origin),
      method,
      cookie,
      authorization,
      now,
    );

  expect(read(path)).toBe(true);
  expect(read(path + "/page/2", { method: "HEAD", now: until - 1 })).toBe(true);

  for (const target of [
    path + "/",
    path + "/page/1",
    path + "/page/3",
    path + "?page=2",
    "/junkyards/texas/195-used-auto-parts-killeen",
    "/junkyards/texas/195-used-auto-parts-killeen/page/2",
    "/_astro/site.css",
    "/api/status",
    "https://another.augusdogus.workers.dev" + path,
  ])
    expect(read(target)).toBe(false);

  expect(read(path, { now: time - 1 })).toBe(false);
  expect(read(path, { now: until })).toBe(false);
  expect(read(path, { method: "POST" })).toBe(false);
  expect(read(path, { cookie: "" })).toBe(false);
  expect(read(path, { cookie: "user=buyer" })).toBe(false);
  expect(read(path, { authorization: "Bearer other" })).toBe(false);
  expect(read(path, { configuration: "" })).toBe(false);
});

test("a pricing grant admits only the exact pricing page and its approved assets", () => {
  const origin = "https://example.augusdogus.workers.dev";
  const token = "fixture";
  const asset = "/_astro/PricingPlans.ABCDEF01.js";

  const configuration = {
    origin,
    issuedAt: 10,
    expiresAt: 20,
    sha256: createHash("sha256").update(token).digest("hex"),
    assets: [asset],
  };

  const read = (
    path: string,
    method = "GET",
    now = 10,
    cookie?: string,
    header = "Bearer " + token,
    assets = [asset],
  ) =>
    permitsPricingRead(
      readPricingGrant(JSON.stringify({ ...configuration, assets })),
      new URL(path, origin),
      method,
      cookie,
      header,
      now,
    );

  expect(read("/pricing")).toBe(true);
  expect(read(asset, "HEAD", 19)).toBe(true);

  const bearer = "Bearer " + token;
  expect(read("/pricing", "GET", 10, undefined, bearer, [])).toBe(true);
  expect(read(asset, "GET", 10, undefined, bearer, [])).toBe(false);

  for (const path of [
    "/pricing/",
    "/pricing?term=annual",
    "/subscribe",
    "/api/dashboard/viewer",
    "/api/buyer-telemetry",
    "/_astro/Other.ABCDEF02.js",
    "https://other.augusdogus.workers.dev/pricing",
  ])
    expect(read(path)).toBe(false);
  expect(read("/pricing", "POST")).toBe(false);
  expect(read("/pricing", "GET", 9)).toBe(false);
  expect(read("/pricing", "GET", 20)).toBe(false);
  expect(read("/pricing", "GET", 10, "theme=dark")).toBe(false);
  expect(read("/pricing", "GET", 10, undefined, "Bearer bad")).toBe(false);
  expect(
    read("/pricing", "GET", 10, undefined, "Bearer " + token, ["/assets/index-ABCDEF01.js"]),
  ).toBe(false);
});
