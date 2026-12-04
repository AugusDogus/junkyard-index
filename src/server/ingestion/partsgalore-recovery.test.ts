import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { fetchPartsGaloreCatalog } from "./partsgalore-client";
import { partsGaloreRecovery } from "./partsgalore-recovery";
import { protectedCrawlHosts } from "./crawl-origin-guard";
import {
  ProviderChunkClock,
  ProviderNotReadyDeferred,
} from "./provider-chunk-clock";

const savedEnv = { ...process.env };
const savedFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = savedFetch;
  process.env = { ...savedEnv };
});

const html = await Bun.file(
  new URL("./fixtures/partsgalore-catalog.html", import.meta.url),
).text();

function fixture(day = new Date().toISOString().slice(0, 10)) {
  const origin =
    "https://junkyard-index-rewrite-crawlbu-fixture.augusdogus.workers.dev";
  Object.assign(process.env, {
    VERCEL_ENV: "production",
    PARTSGALORE_SCHEDULED_DAYS: day,
    CRAWL_BUDGET_ORIGIN: origin,
    CRAWL_BUDGET_VERCEL_KEY: "a".repeat(64),
  });
  const run = {
    id: crypto.randomUUID(),
    source: "partsgalore",
    scheduleKey: day,
    workflowRunId: "workflow",
    status: "running",
    activeSlot: 1,
  };
  const step = { runId: run.id, stepId: "original", attempt: 1 };
  const headers = {
    "content-type": "application/octet-stream",
    "x-partsgalore-run": run.id,
    "x-partsgalore-day": day,
    "x-partsgalore-attempt": crypto.randomUUID(),
    "x-partsgalore-admitted-at": day + "T07:05:00.000Z",
    "x-partsgalore-finished-at": day + "T07:05:01.000Z",
    "x-partsgalore-sha256": createHash("sha256").update(html).digest("hex"),
  };
  let reads = 0;
  function reply(make: () => Response) {
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toBe(origin + "/v1/vercel/partsgalore/recover");
        expect(init?.method).toBe("POST");
        expect(init?.redirect).toBe("error");
        expect(init?.body).toBe(JSON.stringify({ day, runId: run.id }));
        reads++;
        return make();
      },
      { preconnect: savedFetch.preconnect },
    );
  }
  function capture(attempt: number) {
    const c = partsGaloreRecovery(day, run, { ...step, attempt }, "fixture");
    if (!c) throw Error("Missing scheduled run.");
    return c.run(() => Effect.runPromise(fetchPartsGaloreCatalog()));
  }
  return { run, step, day, headers, capture, reply, reads: () => reads };
}

test("the first Parts Galore checkpoint and a later retry recover the same sealed Detroit catalog", async () => {
  const f = fixture("2026-10-01");
  f.reply(() => new Response(html, { headers: f.headers }));
  const first = await f.capture(1);
  expect(first.length).toBeGreaterThan(0);
  expect(await f.capture(2)).toEqual(first);
  expect(f.reads()).toBe(2);
});

test("missing, foreign, partial and corrupt Parts Galore receipts never use the supplier", async () => {
  const f = fixture();
  expect(protectedCrawlHosts()).toContain("parts-galore.com");
  expect(protectedCrawlHosts()).toContain("www.parts-galore.com");
  f.reply(() => new Response(null, { status: 409 }));
  await expect(Effect.runPromise(fetchPartsGaloreCatalog())).rejects.toThrow(
    "scheduled Parts Galore run owns",
  );
  expect(f.reads()).toBe(0);
  const deferred = await f.capture(1).then(
    () => null,
    (e: unknown) => ProviderChunkClock.deferralOf(e),
  );
  expect(deferred).toBeInstanceOf(ProviderNotReadyDeferred);
  const invalidHeaders: [string, string][] = [
    ["x-partsgalore-run", crypto.randomUUID()],
    ["x-partsgalore-day", "2000-01-01"],
    ["x-partsgalore-sha256", "0".repeat(64)],
    ["content-range", "bytes 1-20/21"],
    ["content-length", "1"],
    ["x-partsgalore-finished-at", f.day + "T00:00:00.000Z"],
  ];
  for (const [name, value] of invalidHeaders) {
    const headers = new Headers(f.headers);
    headers.set(name, value);
    f.reply(() => new Response(html, { headers }));
    await expect(f.capture(2)).rejects.toThrow();
  }
  expect(f.reads()).toBe(7);
  expect(() =>
    partsGaloreRecovery(
      f.day,
      { ...f.run, scheduleKey: null },
      f.step,
      "fixture",
    ),
  ).toThrow();
  expect(() =>
    partsGaloreRecovery(
      f.day,
      f.run,
      { ...f.step, runId: crypto.randomUUID() },
      "fixture",
    ),
  ).toThrow();
});
