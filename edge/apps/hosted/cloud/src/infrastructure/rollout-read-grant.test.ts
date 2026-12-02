import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { permitsRolloutRead, readRolloutGrant } from "./rollout-read-grant.ts";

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
