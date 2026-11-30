import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { PairedFixture, pairResponse } from "./bristol-paired-receipts.ts";

const start = Date.parse("2026-11-15T07:00:00Z");
const url = "https://alshnedauto.com/collections/new-arrivals-1";
const ordinary = crypto.randomUUID();

const run = {
  day: "2026-11-15",
  vercelRun: ordinary,
  workerRun: "bristol-2026-11-15",
  startedAt: start,
};

const bytes = new TextEncoder().encode("<html>test</html>");

const observation = {
  ...run,
  ordinal: 0,
  attempt: crypto.randomUUID(),
  physicalSender: "cloudflare",
  capacity: "paired",
  url,
  finalUrl: url,
  status: 200,
  mime: "text/html",
  redirected: false,
  partial: false,
  challenged: false,
  dispatchedAt: start,
  completedAt: start + 10,
  bytes: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
};

const fixture = Schema.decodeUnknownSync(PairedFixture)({ run, observations: [observation] });

const get = {
  method: "GET",
  redirect: "manual",
  cache: "no-store",
  headers: { "user-agent": "JunkyardIndex/1.0", accept: "text/html" },
} as const;

test("paired reads require the same dated run, literal GET and completed bytes", async () => {
  for (const side of ["vercel", "cloudflare"] as const) {
    const result = Effect.runSync(pairResponse(fixture, run, 0, url, get, start + 20, bytes, side));
    expect(await result.text()).toBe("<html>test</html>");
  }

  for (const result of [
    pairResponse(fixture, { ...run, day: "2026-11-16" }, 0, url, get, start + 20, bytes, "vercel"),
    pairResponse(
      fixture,
      { ...run, vercelRun: crypto.randomUUID() },
      0,
      url,
      get,
      start + 20,
      bytes,
      "vercel",
    ),
    pairResponse(fixture, run, 1, url, get, start + 20, bytes, "cloudflare"),
    pairResponse(fixture, run, 0, url + "?page=2", get, start + 20, bytes, "cloudflare"),
    pairResponse(
      fixture,
      run,
      0,
      url,
      { ...get, headers: { ...get.headers, cookie: "test=1" } },
      start + 20,
      bytes,
      "vercel",
    ),
    pairResponse(
      fixture,
      run,
      0,
      url,
      get,
      start + 20,
      new TextEncoder().encode("<html>fake</html>"),
      "vercel",
    ),
    pairResponse(fixture, run, 0, url, get, start, bytes, "cloudflare"),
    pairResponse(fixture, run, 0, url, get, start + 7200000, bytes, "cloudflare"),
    pairResponse(
      fixture,
      run,
      0,
      url,
      { ...get, signal: AbortSignal.abort() },
      start + 20,
      bytes,
      "vercel",
    ),
  ])
    expect(Effect.runSync(Effect.flip(result))._tag).toBe("QuarantinedReceipt");
});

test("separate closing dispatches must be unique, paced and inside the acquisition window", () => {
  const closing = {
    ...observation,
    ordinal: 1,
    attempt: crypto.randomUUID(),
    dispatchedAt: start + 2510,
    completedAt: start + 2520,
  };

  const check = (row: typeof closing) =>
    Schema.is(PairedFixture)({ run, observations: [observation, row] });

  expect(check(closing)).toBeTrue();

  for (const update of [
    { attempt: observation.attempt },
    { ordinal: 0 },
    { dispatchedAt: start + 2509 },
    { completedAt: start + 7200000 },
    { completedAt: start + 30000 },
    { physicalSender: "vercel" },
    { capacity: "fallback" },
    { partial: true },
    { redirected: true },
    { challenged: true },
    { status: 403 },
  ])
    expect(check({ ...closing, ...update })).toBeFalse();
});
